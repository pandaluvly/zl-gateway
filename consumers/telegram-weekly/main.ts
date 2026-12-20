// Job Telegram tổng kết tuần: thứ 2 lúc 07:15 VN, gửi chat riêng của chủ hộp thư. Không gọi Claude, chỉ đếm và liệt kê.
// Theo từng mảng (`weekly_sections` của profile) có 4 phần: việc còn tồn · cuộc chat đang chờ anh · group im quá 5 ngày · lịch tuần tới.
// Mảng cuối "Chat riêng" (spec 2026-12-17 §1): mọi chat riêng chưa thuộc mảng trước, 3 phần (không có "Group im"). Group chỉ theo nhãn.
// Sau các mảng có mục riêng "Việc anh tự thêm" (việc `manual` do chủ hộp thư thêm bằng /viec, không gắn cuộc chat): việc tồn + hẹn tuần tới; không có gì thì bỏ mục.
// Coolify Scheduled Task: `node dist-consumers/consumers/telegram-weekly/main.js` lúc `15 0 * * 1` UTC.
// Gửi xong ⇒ phát sự kiện `digest.weekly` (dedupe theo ngày VN; lỗi phát không làm hỏng job, Kuma đếm event_ok/event_fail/event_off).
// Các mảng theo nhãn và cách gọi chủ hộp thư lấy từ profile (JOBS_PROFILE); profile sai ⇒ job dừng ở stage profile.
// Log chỉ số đếm: không chữ việc, không tên thread, không nội dung tin, không secret.
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { logger } from "../../src/logger.js";
import { createGatewayClient, latestMessage, type FetchFn, type GatewayThread } from "../lib/gateway.js";
import { createEventSink } from "../lib/events.js";
import { loadProfile, type Profile } from "../lib/profile.js";
import { listDirectThreads, listTaggedThreads } from "../lib/scope.js";
import { isoDayVN } from "../lib/vnTime.js";
import { formatDateHeader } from "../telegram-digest/digest.js";
import { sendTelegram } from "../lib/telegram.js";
import {
  buildBacklogLines,
  buildManualBacklogLines,
  buildManualUpcomingLines,
  buildQuietLines,
  buildUpcomingLines,
  buildWeekly,
  DIRECT_TITLE,
  sortWaiting,
  waitingCandidates,
  waitingEntry,
  type SectionLines,
} from "./weekly.js";

const httpUrl = z.string().refine((value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
});

// Tên biến riêng (WEEKLY_*) vì app Coolify dùng chung env với các job khác.
export const envSchema = z.object({
  GATEWAY_URL: httpUrl,
  /** Key có quyền `tasks`, phạm vi các nhãn của profile. Chỉ đọc. */
  WEEKLY_GATEWAY_API_KEY: z.string().regex(/^zg_\S+$/),
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{20,}$/),
  DIGEST_TELEGRAM_CHAT_ID: z.string().regex(/^-?\d+$/),
  OWNER_UID: z.string().regex(/^\d+$/),
  WEEKLY_KUMA_PUSH_URL: httpUrl.optional(),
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
  threads: number;
  backlog: number;
  waiting: number;
  quiet: number;
  upcoming: number;
  /** Việc tồn + hẹn tuần tới của mục "Việc anh tự thêm". */
  manual: number;
  /** Số tin Telegram đã gửi. */
  messages: number;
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

export async function runTelegramWeekly(deps: JobDeps): Promise<JobResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  // Đọc riêng WEEKLY_KUMA_PUSH_URL để env sai ở chỗ khác vẫn báo down được.
  const kumaUrl = httpUrl.safeParse(deps.env.WEEKLY_KUMA_PUSH_URL).success ? deps.env.WEEKLY_KUMA_PUSH_URL : undefined;
  let stage = "env";
  const counts = { threads: 0, backlog: 0, waiting: 0, quiet: 0, upcoming: 0, manual: 0, messages: 0 };
  try {
    const env = parseEnv(deps.env);
    stage = "profile";
    const profile = deps.profile ?? loadProfile(deps.env);
    stage = "gateway";
    const gateway = createGatewayClient({ baseUrl: env.GATEWAY_URL, apiKey: env.WEEKLY_GATEWAY_API_KEY, fetch: doFetch });
    const sink = createEventSink(gateway, "telegram-weekly");

    // Thread theo mảng: gộp các nhãn, khử trùng theo id; thread mang nhãn của hai mảng chỉ thuộc mảng đầu.
    const seen = new Set<string>();
    const bySection: { title: string; threads: GatewayThread[]; direct?: boolean }[] = [];
    for (const section of profile.weekly_sections) {
      const threads = new Map<string, GatewayThread>();
      for (const tag of section.tags) {
        // Lọc lại theo nhãn ở client: key `--all` không tự giới hạn group.
        for (const thread of await listTaggedThreads(gateway, tag)) if (!seen.has(thread.id) && !threads.has(thread.id)) threads.set(thread.id, thread);
      }
      for (const id of threads.keys()) seen.add(id);
      bySection.push({ title: section.title, threads: [...threads.values()] });
    }
    // Mọi chat riêng còn lại (spec 2026-12-17 §1). Chỉ group có nhãn mới vào bản tin.
    const direct = (await listDirectThreads(gateway)).filter((thread) => !seen.has(thread.id));
    for (const thread of direct) seen.add(thread.id);
    bySection.push({ title: DIRECT_TITLE, threads: direct, direct: true });
    counts.threads = seen.size;

    const open = await gateway.listTasks({ status: "open", kind: "task" });
    const snoozed = await gateway.listTasks({ status: "snoozed", kind: "task" });
    // Hẹn đã tạo lịch (done) và hẹn chưa tạo lịch (open).
    const events = [...(await gateway.listTasks({ status: "done", kind: "event" })), ...(await gateway.listTasks({ status: "open", kind: "event" }))];
    const tasks = [...open, ...snoozed];

    const sections: SectionLines[] = [];
    for (const { title, threads, direct: directOnly } of bySection) {
      const ids = new Set(threads.map((thread) => thread.id));
      const entries = [];
      // Đọc tin cuối chỉ của thread user nằm trong cửa sổ chờ (lọc theo last_message_at trước để khỏi gọi thừa).
      for (const thread of waitingCandidates(threads, now)) {
        const entry = waitingEntry(thread, await latestMessage(gateway, thread), env.OWNER_UID, now);
        if (entry) entries.push(entry);
      }
      const section: SectionLines = {
        title,
        backlog: buildBacklogLines(tasks, ids, now),
        waiting: sortWaiting(entries),
        quiet: directOnly ? null : buildQuietLines(threads, now),
        upcoming: buildUpcomingLines(events, ids, now),
      };
      // Mảng chat riêng không có gì thì bỏ hẳn (giữ tin gọn).
      if (directOnly && section.backlog.length === 0 && section.waiting.length === 0 && section.upcoming.length === 0) continue;
      counts.backlog += section.backlog.length;
      counts.waiting += section.waiting.length;
      counts.quiet += section.quiet?.length ?? 0;
      counts.upcoming += section.upcoming.length;
      sections.push(section);
    }

    const manual = { backlog: buildManualBacklogLines(tasks, now), upcoming: buildManualUpcomingLines(events, now) };
    counts.manual = manual.backlog.length + manual.upcoming.length;

    stage = "telegram";
    const text = buildWeekly(sections, now, manual, profile.owner);
    counts.messages = await sendTelegram({ botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.DIGEST_TELEGRAM_CHAT_ID, text, fetch: doFetch });
    logger.info("telegram-weekly sent", counts);
    await sink.emit({
      type: "digest.weekly",
      severity: "info",
      title: `Tổng kết tuần · ${formatDateHeader(now)}`,
      summary: text,
      data: { threads: counts.threads, backlog: counts.backlog, waiting: counts.waiting, quiet: counts.quiet, upcoming: counts.upcoming, manual: counts.manual },
      dedupe_key: `digest.weekly:${isoDayVN(now)}`,
    });

    await pushKuma(doFetch, kumaUrl, "up", `threads=${counts.threads} backlog=${counts.backlog} waiting=${counts.waiting} quiet=${counts.quiet} upcoming=${counts.upcoming} manual=${counts.manual} msgs=${counts.messages} ${sink.summary()}`);
    return { ok: true, ...counts };
  } catch (error) {
    // Thông báo lỗi của các lib không chứa nội dung tin hay secret; vẫn chỉ log tên + thông báo.
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : "unknown error";
    logger.error("telegram-weekly failed", { stage, error: name, detail: message });
    await pushKuma(doFetch, kumaUrl, "down", `failed at ${stage}: ${name}`);
    return { ok: false, ...counts, stage };
  }
}

export async function main(deps: JobDeps = { env: process.env }): Promise<number> {
  const result = await runTelegramWeekly(deps);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
