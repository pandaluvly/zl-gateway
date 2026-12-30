import type { FastifyInstance } from "fastify";
import { applyMembershipRules } from "./admin.js";
import { startServer } from "./api/server.js";
import { WebhookDispatcher } from "./api/webhooks.js";
import { loadConfig } from "./config.js";
import { confirmSettings } from "./confirm/settings.js";
import { createPool } from "./db/pool.js";
import { holdZaloApiLock } from "./db/zaloApiLock.js";
import { backoffMs, errorCode } from "./errors.js";
import { logger } from "./logger.js";
import { ProfileSync } from "./listener/profiles.js";
import { MessageStore } from "./listener/store.js";
import { ListenerSupervisor, type ListenerStatus } from "./listener/supervisor.js";
import { syncDirectory } from "./listener/syncDirectory.js";
import { createNotifier } from "./notify/telegram.js";
import { DbSessionProvider } from "./session/dbSessionProvider.js";
import { QrLogin } from "./session/qrLogin.js";
import { takeQrRequest } from "./session/qrRequest.js";
import { EnvSessionProvider, RealZaloClient } from "./zalo/client.js";
import { isLoginRejected } from "./zalo/loginError.js";
import { ZaloRateLimit } from "./zalo/rateLimit.js";

const config = loadConfig();
// createPool() chưa mở kết nối nào.
const database = createPool(config.DATABASE_URL);
// Pool riêng cho API và webhook: truy vấn nặng không được chiếm hết kết nối ghi tin của listener.
const apiDatabase = createPool(config.DATABASE_URL);
const encryptionKey = Buffer.from(config.SESSION_ENC_KEY, "base64");
const webhooks = new WebhookDispatcher(apiDatabase, encryptionKey);
const notifier = createNotifier(config);
const sessionStore = new DbSessionProvider(database, encryptionKey);
// Client sau khi quét QR luôn đọc phiên từ DB, kể cả khi lúc khởi động dùng file.
const qrLogin = new QrLogin(() => new RealZaloClient(sessionStore), sessionStore, notifier);
// `status` dùng cho healthz khi chưa có listener (đang khởi động, hoặc need_qr ngay từ đầu).
const running: { listener?: ListenerSupervisor; client?: RealZaloClient; rateLimit?: ZaloRateLimit; profiles?: ProfileSync; server?: FastifyInstance; status: ListenerStatus } = { status: "reconnecting" };
let directorySync: Promise<unknown> = Promise.resolve();
let stopping = false;
let membershipRunning = false;
let membershipTimer: NodeJS.Timeout | undefined;

const MEMBERSHIP_RULES_INTERVAL_MS = 15 * 60_000;

/** Áp luật nhãn theo thành viên. Lỗi chỉ log; đang chạy dở thì bỏ qua lượt này. */
async function runMembershipRules(stage: "directory_sync" | "interval"): Promise<void> {
  if (membershipRunning || stopping) return;
  membershipRunning = true;
  try {
    const added = await applyMembershipRules(database);
    logger.info("membership tag rules applied", { stage, added });
  } catch (error) {
    logger.warn("could not apply membership tag rules", { stage, name: error instanceof Error ? error.name : null, code: errorCode(error) ?? null });
  } finally {
    membershipRunning = false;
  }
}

const stop = (): void => {
  if (stopping) return;
  stopping = true;
  // Chốt chặn: một query treo không được giữ tiến trình sống mãi.
  setTimeout(() => process.exit(1), 15_000).unref();
  clearInterval(membershipTimer);
  running.profiles?.stop();
  void (async () => {
    try {
      await running.listener?.stop();
      webhooks.stop();
      await running.server?.close();
      await database.end();
      await apiDatabase.end();
      // Thoát hẳn: đồng bộ danh bạ / hàng đợi Zalo có thể còn timer đang chờ.
      // Kết nối giữ advisory lock đóng theo tiến trình.
      process.exit(0);
    } catch (error) {
      logger.error("shutdown failed", { error });
      process.exit(1);
    }
  })();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

// Tiến trình không tự thoát: thoát thì container khởi động lại và đăng nhập Zalo lần nữa.
setInterval(() => undefined, 3_600_000);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Thử lại tới khi được, giãn tối đa 5 phút. Trả undefined nếu tiến trình đang tắt. */
async function retry<T>(label: string, operation: () => Promise<T>, giveUp: (error: unknown) => boolean = () => false): Promise<T | undefined> {
  for (let attempt = 0; !stopping; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (stopping) break;
      if (giveUp(error)) throw error;
      // Chỉ name và code: message của lỗi zca-js có thể chứa ngữ cảnh phiên.
      logger.warn(`${label} failed; will retry`, { name: error instanceof Error ? error.name : null, code: errorCode(error) ?? null });
      await sleep(backoffMs(attempt));
    }
  }
  return undefined;
}

async function needQr(): Promise<void> {
  logger.error("Zalo login rejected; waiting for a new QR login");
  running.status = "need_qr";
  try {
    await database.query("UPDATE accounts SET status='need_qr',updated_at=now()");
  } catch (error) {
    logger.error("could not record need_qr", { code: errorCode(error) ?? null });
  }
  await notifier.alert("need_qr");
}

/** Ghi tài khoản, chạy listener trên một client đã đăng nhập, rồi đồng bộ danh bạ ở nền. */
async function startListener(client: RealZaloClient): Promise<void> {
  if (stopping) return;
  const account = await retry("account registration", () => database.query<{ id: number }>("INSERT INTO accounts (zalo_uid,status,last_connected_at) VALUES ($1,'active',now()) ON CONFLICT (zalo_uid) DO UPDATE SET status='active',last_connected_at=now(),updated_at=now() RETURNING id", [client.getOwnId()]));
  if (stopping) return;
  const accountId = account?.rows[0]?.id;
  if (!accountId) throw new Error("Could not create listener account");
  const rateLimit = new ZaloRateLimit(client);
  const store = new MessageStore(database, accountId, rateLimit, notifier, (msgId) => webhooks.publish(msgId));
  const listener = new ListenerSupervisor(client, store, database, accountId, notifier, config.KUMA_PUSH_URL);
  running.listener = listener;
  running.client = client;
  running.rateLimit = rateLimit;
  running.profiles?.stop();
  const profiles = new ProfileSync(database, rateLimit, () => listener.status === "connected", () => { void notifier.alert("directory_sync_failed"); });
  running.profiles = profiles;
  running.status = "reconnecting";
  await listener.start(true);
  if (stopping) return;
  // Nối đuôi: đăng nhập lại không được mở hai lượt đồng bộ song song.
  directorySync = directorySync.then(() => syncDirectory(database, accountId, rateLimit)).then(
    (synced) => synced ? runMembershipRules("directory_sync") : undefined,
  ).catch((error: unknown) => {
    if (stopping) return;
    logger.error("directory sync failed", { error });
    void notifier.alert("directory_sync_failed");
  }).then(() => { if (!stopping) profiles.start(); });
  logger.info("zl-gateway listener started");
}

async function run(): Promise<void> {
  // DB và khoá phải sẵn sàng trước khi đụng tới Zalo.
  await retry("database connection", () => database.query("SELECT 1"));
  if (stopping) return;
  await holdZaloApiLock(config.DATABASE_URL);
  if (stopping) return;

  const sessions = config.ZALO_CREDENTIALS_FILE ? new EnvSessionProvider(config.ZALO_CREDENTIALS_FILE) : sessionStore;
  const client = new RealZaloClient(sessions);
  try {
    // client.login() tự giãn tối thiểu 60s giữa hai lần.
    await retry("Zalo login", () => client.login(), isLoginRejected);
  } catch (error) {
    if (!isLoginRejected(error)) throw error;
    await needQr();
    return;
  }
  await startListener(client);
}

/** Chạy luồng QR theo yêu cầu của `login:qr`, rồi thay listener cũ bằng listener của phiên mới. */
async function loginByQr(): Promise<void> {
  const result = await qrLogin.run({ manual: true });
  if (result.status !== "ok" || stopping) return;
  await running.listener?.stop();
  running.listener = undefined;
  running.client = undefined;
  running.rateLimit = undefined;
  running.profiles?.stop();
  running.profiles = undefined;
  await startListener(result.client);
}

async function pollQrRequest(): Promise<void> {
  if (stopping) return;
  try {
    // Luôn lấy cờ, kể cả khi đang có luồng QR (run() trả "busy"), để cờ không nổ lại về sau.
    if (!await takeQrRequest(database)) return;
  } catch (error) {
    logger.warn("could not check for a QR request", { code: errorCode(error) ?? null });
    return;
  }
  void loginByQr().catch((error: unknown) => {
    if (!stopping) logger.error("QR login could not start the listener", { name: error instanceof Error ? error.name : null, code: errorCode(error) ?? null });
  });
}

// API chạy trước và độc lập với Zalo: need_qr hay stopped vẫn đọc được tin. Không chờ, không thoát khi lỗi.
void retry("API listen", async () => {
  running.server = await startServer(
    {
      pool: apiDatabase,
      encryptionKey,
      listenerStatus: () => running.listener?.status ?? running.status,
      // Outbox dùng lại phiên của listener; listener chưa "connected" thì không gửi (503). Không đăng nhập mới.
      zaloClient: () => running.listener?.status === "connected" ? running.client ?? null : null,
      publishEvent: (id) => webhooks.publishEvent(id),
      // Đọc thêm từ Zalo dùng chung hàng đợi chậm của listener (cách nhau ≥ 3 giây với mọi lệnh khác).
      zaloReader: () => {
        const limiter = running.rateLimit;
        return running.listener?.status === "connected" && limiter ? (call) => limiter.read(call) : null;
      },
      confirm: confirmSettings(config),
      ...(config.MAX_DOWNLOAD_BYTES !== undefined ? { maxDownloadBytes: config.MAX_DOWNLOAD_BYTES } : {}),
      ...(config.OUTBOX_FILES_DIR !== undefined ? { outboxFilesDir: config.OUTBOX_FILES_DIR } : {}),
    },
    config.API_HOST,
    config.API_PORT,
  );
});

await run().catch((error: unknown) => {
  // Đang tắt thì lỗi khởi động dở dang là bình thường; stop() lo việc thoát.
  if (!stopping) logger.error("startup failed; process stays alive", { name: error instanceof Error ? error.name : null, code: errorCode(error) ?? null });
});
// Chỉ nghe yêu cầu QR sau khi khởi động xong: lúc đó đã giữ khoá và không còn lần đăng nhập nào dở dang.
if (!stopping) setInterval(() => void pollQrRequest(), 30_000);
if (!stopping) membershipTimer = setInterval(() => void runMembershipRules("interval"), MEMBERSHIP_RULES_INTERVAL_MS);
