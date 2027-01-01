// Job chốt cuối ngày qua Telegram (21:00 VN): gửi chủ hộp thư MỘT tin (chia phần nếu dài) gồm việc hạn hôm nay chưa xong, việc quá hạn
// (kèm nút Xong/Mai như bản tin sáng) và chat riêng đang chờ chủ hộp thư trả lời. Ba mục đều trống thì không gửi gì (vẫn push Kuma up).
// Coolify Scheduled Task: `node dist-consumers/consumers/telegram-evening/main.js` lúc `0 14 * * *` UTC (21:00 VN), timeout 300 giây.
// Không gọi Claude, không ghi gì vào gateway (chỉ đọc việc và thread; nút Xong/Mai do job telegram-bot xử lý).
// Dùng lại key của bản tin sáng (DIGEST_GATEWAY_API_KEY, quyền tasks). Chat chờ: MỌI chat riêng (spec 2026-12-17 §1), không đọc group. Không lưu trạng thái.
// Có gửi tin ⇒ phát sự kiện `digest.evening` (dedupe theo ngày VN; lỗi phát không làm hỏng job, Kuma đếm event_ok/event_fail/event_off).
// Cách gọi chủ hộp thư lấy từ profile (JOBS_PROFILE); profile sai ⇒ job dừng ở stage profile.
// Log chỉ số đếm: không nội dung tin, không tên người/thread, không chữ việc, không secret.
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { logger } from "../../src/logger.js";
import { createGatewayClient, latestMessage, type FetchFn } from "../lib/gateway.js";
import { createEventSink } from "../lib/events.js";
import { loadProfile, type Profile } from "../lib/profile.js";
import { listDirectThreads } from "../lib/scope.js";
import { sendTelegram } from "../lib/telegram.js";
import { isoDayVN } from "../lib/vnTime.js";
import { buildKeyboard, formatDateHeader, manualSourceName, partitionDigest } from "../telegram-digest/digest.js";
import { askedBeforeAck } from "../lib/waiting.js";
import { buildEvening, classifyTasks, isWaitingChat, recentPrivateThreads, sortWaiting, type WaitingChat } from "./evening.js";

const httpUrl = z.string().refine((value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
});

// Dùng lại biến của telegram-digest (cùng key, cùng chat); chỉ URL Kuma là riêng.
export const envSchema = z.object({
  GATEWAY_URL: httpUrl,
  DIGEST_GATEWAY_API_KEY: z.string().regex(/^zg_\S+$/),
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{20,}$/),
  DIGEST_TELEGRAM_CHAT_ID: z.string().regex(/^-?\d+$/),
  OWNER_UID: z.string().regex(/^\d+$/),
  EVENING_KUMA_PUSH_URL: httpUrl.optional(),
});

export type JobEnv = z.infer<typeof envSchema>;

export class EnvError extends Error {
  constructor(readonly keys: string[]) {
    // Chỉ tên biến, không giá trị.
    super(`Invalid or missing env: ${keys.join(", ")}`);
    this.name = "EnvError";
  }
}

export function parseEnv(raw: Record<string, string | undefined>): JobEnv {
  const cleaned = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, value === "" ? undefined : value]));
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) throw new EnvError([...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "?")))]);
  return parsed.data;
}

export type JobDeps = Readonly<{
  env: Record<string, string | undefined>;
  fetch?: FetchFn;
  now?: () => Date;
  /** Profile chủ hộp thư; mặc định đọc JOBS_PROFILE trong `env`. */
  profile?: Profile;
}>;

export type JobResult = Readonly<{
  ok: boolean;
  /** Việc hạn hôm nay chưa xong (trước khi cắt 20). */
  tasksToday: number;
  /** Việc quá hạn (trước khi cắt 20). */
  tasksOverdue: number;
  /** Việc chưa có hạn (chỉ đếm). */
  noDue: number;
  /** Chat riêng chờ chủ hộp thư trả lời (trước khi cắt 15). */
  waiting: number;
  /** Số tin Telegram đã gửi (0 khi ba mục trống). */
  parts: number;
  stage?: string;
}>;

async function pushKuma(doFetch: FetchFn, url: string | undefined, status: "up" | "down", msg: string): Promise<void> {
  if (!url) return;
  try {
    const target = new URL(url);
    target.searchParams.set("status", status);
    target.searchParams.set("msg", msg);
    const response = await doFetch(target, { signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) logger.warn("kuma push failed", { status: response.status });
  } catch {
    // URL có token: không log URL.
    logger.warn("kuma push failed", { reason: "network" });
  }
}

export async function runTelegramEvening(deps: JobDeps): Promise<JobResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  // Đọc riêng EVENING_KUMA_PUSH_URL để env sai ở chỗ khác vẫn báo down được.
  const kumaUrl = httpUrl.safeParse(deps.env.EVENING_KUMA_PUSH_URL).success ? deps.env.EVENING_KUMA_PUSH_URL : undefined;
  let stage = "env";
  let tasksToday = 0;
  let tasksOverdue = 0;
  let noDue = 0;
  let waitingCount = 0;
  let parts = 0;
  const result = (ok: boolean): JobResult => ({ ok, tasksToday, tasksOverdue, noDue, waiting: waitingCount, parts, ...(ok ? {} : { stage }) });
  try {
    const env = parseEnv(deps.env);
    stage = "profile";
    const profile = deps.profile ?? loadProfile(deps.env);

    stage = "gateway";
    const gateway = createGatewayClient({ baseUrl: env.GATEWAY_URL, apiKey: env.DIGEST_GATEWAY_API_KEY, fetch: doFetch });
    const sink = createEventSink(gateway, "telegram-evening");
    const tasks = [...(await gateway.listTasks({ status: "open", kind: "task" })), ...(await gateway.listTasks({ status: "snoozed", kind: "task" }))];
    const classified = classifyTasks(tasks, isoDayVN(now), manualSourceName(profile.owner));
    tasksToday = classified.today.length;
    tasksOverdue = classified.overdue.length;
    noDue = classified.noDue;

    // Mọi chat riêng, có nhãn hay không (spec 2026-12-17 §1); chỉ đọc tin cuối của chat có tin trong 72 giờ. Không đọc group.
    const waiting: WaitingChat[] = [];
    for (const thread of recentPrivateThreads([await listDirectThreads(gateway)], now)) {
      const last = await latestMessage(gateway, thread);
      if (last !== null && (isWaitingChat(last, env.OWNER_UID) || await askedBeforeAck(gateway, last, env.OWNER_UID))) waiting.push({ thread, at: Date.parse(last.ts) });
    }
    waitingCount = waiting.length;
    logger.info("telegram-evening data loaded", { tasksToday, tasksOverdue, noDue, waiting: waitingCount });

    stage = "telegram";
    const lines = buildEvening({ today: classified.today, overdue: classified.overdue, noDue, waiting: sortWaiting(waiting) }, now, profile.owner);
    const chunks = partitionDigest(lines);
    for (const part of chunks) {
      await sendTelegram({
        botToken: env.TELEGRAM_BOT_TOKEN,
        chatId: env.DIGEST_TELEGRAM_CHAT_ID,
        text: part.text,
        ...(part.items.length > 0 ? { replyMarkup: buildKeyboard(part.items) } : {}),
        fetch: doFetch,
      });
      parts += 1;
    }
    if (parts > 0) {
      await sink.emit({
        type: "digest.evening",
        severity: "info",
        title: `Chốt ngày · ${formatDateHeader(now)}`,
        summary: chunks.map((part) => part.text).join("\n"),
        data: { tasks_today: tasksToday, tasks_overdue: tasksOverdue, no_due: noDue, waiting: waitingCount },
        dedupe_key: `digest.evening:${isoDayVN(now)}`,
      });
    }
    logger.info("telegram-evening done", { tasksToday, tasksOverdue, noDue, waiting: waitingCount, parts });

    await pushKuma(doFetch, kumaUrl, "up", `tasks_today=${tasksToday} tasks_overdue=${tasksOverdue} no_due=${noDue} waiting=${waitingCount} parts=${parts} ${sink.summary()}`);
    return result(true);
  } catch (error) {
    // Thông báo lỗi của các lib không chứa nội dung tin hay secret; vẫn chỉ log tên + thông báo.
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : "unknown error";
    logger.error("telegram-evening failed", { stage, error: name, detail: message, tasksToday, tasksOverdue, waiting: waitingCount, parts });
    await pushKuma(doFetch, kumaUrl, "down", `failed at ${stage}: ${name}`);
    return result(false);
  }
}

export async function main(deps: JobDeps = { env: process.env }): Promise<number> {
  const result = await runTelegramEvening(deps);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
