// Job báo cáo sáng vào Google Sheet: đọc group mang các nhãn `sheet_daily.tags` của profile qua gateway, tóm tắt bằng Claude,
// ghi vào tab `sheet_daily.tab` (mỗi group một dòng, chạy lại trong ngày thì thay dòng của ngày đó).
// Coolify Scheduled Task: `node dist-consumers/consumers/sheet-daily/main.js`, ví dụ 30 0 * * * UTC (07:30 VN).
// Profile không có `sheet_daily` ⇒ job báo lỗi ở stage profile (đừng tạo Scheduled Task khi không dùng).
// Log chỉ số đếm: không nội dung tin, không tên người, không tên group, không secret.
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { logger } from "../../src/logger.js";
import { runClaude } from "../lib/claude.js";
import { createGatewayClient, latestMessage, type FetchFn, type GatewayMessage } from "../lib/gateway.js";
import { formatDayVN, mergeMessages, mergeThreads, WINDOW_MS } from "../lib/format.js";
import { getSheetsAccessToken, wifIdentity, wifSubject } from "../lib/google.js";
import { loadProfile, ProfileError, type Profile } from "../lib/profile.js";
import { createSheetsClient, replaceDayRows } from "../lib/sheets.js";
import { buildRows, buildStats, buildSummaryPrompt, cleanSummary, HEADER } from "./report.js";

const httpUrl = z.string().refine((value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
});

export const envSchema = z.object({
  GATEWAY_URL: httpUrl,
  GATEWAY_API_KEY: z.string().regex(/^zg_\S+$/),
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1),
  GOOGLE_WIF_PRIVATE_KEY: z.string().min(1),
  GOOGLE_WIF_AUDIENCE: z.string().regex(/^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[^/]+\/providers\/[^/]+$/),
  GOOGLE_SA_EMAIL: z.string().regex(/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/),
  SHEET_DAILY_ID: z.string().regex(/^[A-Za-z0-9_-]{10,100}$/),
  KUMA_PUSH_URL: httpUrl.optional(),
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
  /** Gọi Claude; mặc định runClaude với token từ env. */
  summarize?: (prompt: string) => Promise<string | null>;
  now?: () => Date;
  /** Profile đã đọc sẵn (test); mặc định loadProfile(env). */
  profile?: Profile;
}>;

export type JobResult = Readonly<{ ok: boolean; groups: number; messages: number; summaryFailures: number; stage?: string }>;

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

export async function runSheetDaily(deps: JobDeps): Promise<JobResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  // Đọc riêng KUMA_PUSH_URL để env sai ở chỗ khác vẫn báo down được.
  const kumaUrl = httpUrl.safeParse(deps.env.KUMA_PUSH_URL).success ? deps.env.KUMA_PUSH_URL : undefined;
  let stage = "env";
  let groups = 0;
  let messages = 0;
  let summaryFailures = 0;
  try {
    const env = parseEnv(deps.env);
    stage = "profile";
    const report = (deps.profile ?? loadProfile(deps.env)).sheet_daily;
    if (report === null) throw new ProfileError("Profile không có sheet_daily: job sheet-daily đang tắt");
    const summarize = deps.summarize ?? ((prompt: string) => runClaude(prompt, { oauthToken: env.CLAUDE_CODE_OAUTH_TOKEN }));

    stage = "gateway";
    const gateway = createGatewayClient({ baseUrl: env.GATEWAY_URL, apiKey: env.GATEWAY_API_KEY, fetch: doFetch });
    const since = new Date(now.getTime() - WINDOW_MS).toISOString();
    const threads = mergeThreads(await Promise.all(report.tags.map((tag) => gateway.listThreads(tag, "group"))));
    const threadIds = new Set(threads.map((thread) => thread.id));
    const recent = mergeMessages(await Promise.all(report.tags.map((tag) => gateway.listMessages(tag, since))))
      .filter((message) => threadIds.has(message.thread_id));
    const withRecent = new Set(recent.map((message) => message.thread_id));
    const lastMessages = new Map<string, GatewayMessage | null>();
    for (const thread of threads) {
      if (!withRecent.has(thread.id)) lastMessages.set(thread.id, await latestMessage(gateway, thread));
    }
    const stats = buildStats(threads, recent, lastMessages, now, report.tags);
    groups = stats.length;
    messages = stats.reduce((sum, s) => sum + s.recent.length, 0);
    logger.info("sheet-daily data loaded", { groups, messages, activeGroups: withRecent.size });

    stage = "claude";
    const summaries = new Map<string, string | null>();
    // Tuần tự: một lần gọi Claude mỗi group có tin mới.
    for (const s of stats) {
      if (s.recent.length === 0) continue;
      let summary: string | null = null;
      try {
        summary = cleanSummary(await summarize(buildSummaryPrompt(s, report.summary)));
      } catch {
        summary = null;
      }
      if (summary === null) summaryFailures += 1;
      summaries.set(s.thread.id, summary);
    }

    stage = "google";
    const subject = wifSubject(deps.env, "sheet");
    const identity = wifIdentity(deps.env);
    const accessToken = await getSheetsAccessToken({
      privateKey: env.GOOGLE_WIF_PRIVATE_KEY,
      audience: env.GOOGLE_WIF_AUDIENCE,
      serviceAccountEmail: env.GOOGLE_SA_EMAIL,
      subject,
      identity,
      fetch: doFetch,
      now: () => now.getTime(),
    });

    stage = "sheets";
    const rows = buildRows(stats, summaries, now);
    const sheets = createSheetsClient({ spreadsheetId: env.SHEET_DAILY_ID, tabName: report.tab, accessToken, fetch: doFetch });
    const removed = await replaceDayRows(sheets, formatDayVN(now), HEADER, rows);
    logger.info("sheet-daily sheet written", { rows: rows.length, replacedRows: removed, summaryFailures });

    await pushKuma(doFetch, kumaUrl, "up", `groups=${groups} msgs=${messages} sum_fail=${summaryFailures}`);
    return { ok: true, groups, messages, summaryFailures };
  } catch (error) {
    // Thông báo lỗi của các lib không chứa nội dung tin hay secret; vẫn chỉ log tên + thông báo.
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : "unknown error";
    logger.error("sheet-daily failed", { stage, error: name, detail: message });
    await pushKuma(doFetch, kumaUrl, "down", `failed at ${stage}: ${name}`);
    return { ok: false, groups, messages, summaryFailures, stage };
  }
}

export async function main(deps: JobDeps = { env: process.env }): Promise<number> {
  const result = await runSheetDaily(deps);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
