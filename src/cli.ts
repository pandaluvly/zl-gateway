import { adminCommands, runAdminCommand } from "./adminCommands.js";
import { loadConfig } from "./config.js";
import { runConfirmCommand } from "./confirm/cli.js";
import { createPool } from "./db/pool.js";
import { tryZaloApiLock } from "./db/zaloApiLock.js";
import { syncDirectory } from "./listener/syncDirectory.js";
import { createNotifier } from "./notify/telegram.js";
import { TerminalQrNotifier } from "./notify/terminalQr.js";
import { DbSessionProvider } from "./session/dbSessionProvider.js";
import { QrLogin } from "./session/qrLogin.js";
import { requestQr } from "./session/qrRequest.js";
import { EnvSessionProvider, RealZaloClient } from "./zalo/client.js";
import { ZaloRateLimit } from "./zalo/rateLimit.js";

async function syncDirectoryCommand(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.DATABASE_URL);
  let release: (() => Promise<void>) | null = null;
  try {
    release = await tryZaloApiLock(config.DATABASE_URL);
    if (!release) {
      console.error("daemon đang chạy, dùng --force sau khi dừng daemon");
      process.exitCode = 1;
      return;
    }
    const sessions = config.ZALO_CREDENTIALS_FILE
      ? new EnvSessionProvider(config.ZALO_CREDENTIALS_FILE)
      : new DbSessionProvider(pool, Buffer.from(config.SESSION_ENC_KEY, "base64"));
    const client = new RealZaloClient(sessions);
    await client.login();
    const account = await pool.query<{ id: number }>("INSERT INTO accounts (zalo_uid,status) VALUES ($1,'active') ON CONFLICT (zalo_uid) DO UPDATE SET updated_at=now() RETURNING id", [client.getOwnId()]);
    const accountId = account.rows[0]?.id;
    if (!accountId) throw new Error("Account must be started once before directory sync");
    await syncDirectory(pool, accountId, new ZaloRateLimit(client), process.argv.includes("--force"));
  } finally {
    try {
      await release?.();
    } finally {
      await pool.end();
    }
  }
}

async function loginQrCommand(terminal: boolean): Promise<void> {
  const config = loadConfig();
  const notifier = terminal ? new TerminalQrNotifier((line) => { console.log(line); }) : createNotifier(config);
  if (!notifier.deliversQr) {
    console.error("thiếu TELEGRAM_BOT_TOKEN hoặc TELEGRAM_CHAT_ID, không có chỗ gửi QR; muốn hiện mã trên màn hình thì thêm --terminal");
    process.exitCode = 1;
    return;
  }
  const pool = createPool(config.DATABASE_URL);
  let release: (() => Promise<void>) | null = null;
  try {
    release = await tryZaloApiLock(config.DATABASE_URL);
    if (!release && terminal) {
      console.error("gateway đang chạy và giữ phiên Zalo. Dừng nó trước (docker compose stop gateway), quét xong thì chạy lại");
      process.exitCode = 1;
      return;
    }
    if (!release) {
      await requestQr(pool);
      console.log("daemon sẽ gửi QR qua Telegram trong ~30 giây");
      return;
    }
    const sessions = new DbSessionProvider(pool, Buffer.from(config.SESSION_ENC_KEY, "base64"));
    const qrLogin = new QrLogin(() => new RealZaloClient(sessions), sessions, notifier);
    console.log(terminal ? "đang lấy mã QR từ Zalo" : "đang gửi QR qua Telegram, chờ quét");
    const result = await qrLogin.run({ manual: true });
    if (result.status === "ok") {
      console.log("đã đăng nhập và lưu phiên");
    } else {
      console.error(`đăng nhập QR không thành công (${result.status})`);
      process.exitCode = 1;
    }
  } finally {
    try {
      await release?.();
    } finally {
      await pool.end();
    }
  }
}

const [name, ...args] = process.argv.slice(2);
const adminCommand = name && Object.hasOwn(adminCommands, name) ? adminCommands[name] : undefined;

if (name === "sync:directory") await syncDirectoryCommand();
else if (name === "login:qr") await loginQrCommand(args.includes("--terminal"));
else if (name === "confirm") await runConfirmCommand(args);
else if (adminCommand) await runAdminCommand(adminCommand, args, () => createPool(loadConfig().DATABASE_URL));
else {
  console.error(["Lệnh có sẵn:", "sync:directory [--force]", "login:qr [--terminal]", "confirm [<số việc>]", ...Object.values(adminCommands).map((command) => command.usage)].join("\n  "));
  process.exitCode = 1;
}
