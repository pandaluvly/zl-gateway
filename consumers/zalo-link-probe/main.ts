// Job đo hạn link file của Zalo (spec 2026-12-17 §3). Coolify Scheduled Task: `node dist-consumers/consumers/zalo-link-probe/main.js`
// lúc `10 20 * * *` UTC (03:10 VN). Với mỗi mốc tuổi 1…180 ngày: lấy tối đa 5 tin ảnh/file có `attachment.href` trong khoảng
// [tuổi, tuổi+1) ngày trước (GET /v1/messages?since=…, đọc từng trang, tối đa 4 trang), rồi GET link với `Range: bytes=0-0`
// qua allowlist host Zalo và chuyển hướng như lib/zaloMedia. "Còn" = 200 hoặc 206.
// Không tải nội dung, không ghi gì (gateway hay đĩa). Log đúng MỘT dòng JSON số đếm `{buckets: {"1": {checked, alive}, …}}`;
// không log link, nội dung, tên. Đẩy Kuma nếu có PROBE_KUMA_PUSH_URL. Key: dùng lại ALERT_GATEWAY_API_KEY (key báo gấp).
import { setDefaultResultOrder } from "node:dns";
import { setDefaultAutoSelectFamily } from "node:net";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { logger } from "../../src/logger.js";
import { createGatewayClient, type FetchFn } from "../lib/gateway.js";
import { probe } from "../lib/zaloMedia.js";
import { AGE_BUCKETS_DAYS, bucketRange, collectSamples, emptySummary, kumaMessage, MAX_PAGES_PER_BUCKET, PAGE_SIZE, SAMPLE_PER_BUCKET, type Summary } from "./sample.js";

const httpUrl = z.string().refine((value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
});

export const envSchema = z.object({
  GATEWAY_URL: httpUrl,
  ALERT_GATEWAY_API_KEY: z.string().regex(/^zg_\S+$/),
  PROBE_KUMA_PUSH_URL: httpUrl.optional(),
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
  /** Dùng cho gateway, link Zalo và Kuma. */
  fetch?: FetchFn;
  now?: () => Date;
  /** Chờ trước khi thử lại link lỗi mạng (test đặt 0). */
  retryDelayMs?: number;
}>;

export type JobResult = Readonly<{ ok: boolean; buckets: Summary; stage?: string }>;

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

export async function runLinkProbe(deps: JobDeps): Promise<JobResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  const kumaUrl = httpUrl.safeParse(deps.env.PROBE_KUMA_PUSH_URL).success ? deps.env.PROBE_KUMA_PUSH_URL : undefined;
  const buckets = emptySummary();
  let stage = "env";
  try {
    const env = parseEnv(deps.env);
    const gateway = createGatewayClient({ baseUrl: env.GATEWAY_URL, apiKey: env.ALERT_GATEWAY_API_KEY, fetch: doFetch });
    for (const age of AGE_BUCKETS_DAYS) {
      stage = "gateway";
      const range = bucketRange(now, age);
      const picked = new Map<string, string>();
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES_PER_BUCKET; page += 1) {
        const result = await gateway.messagePage({ since: new Date(range.start).toISOString(), limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
        const { passed } = collectSamples(result.data, range, picked);
        if (passed || picked.size >= SAMPLE_PER_BUCKET || !result.next_cursor) break;
        cursor = result.next_cursor;
      }
      stage = "probe";
      const count = buckets[String(age)]!;
      // Tuần tự: tối đa 55 link mỗi lượt, không dồn máy chủ Zalo.
      for (const href of picked.values()) {
        const checked = await probe(href, { fetch: doFetch, ...(deps.retryDelayMs === undefined ? {} : { retryDelayMs: deps.retryDelayMs }) });
        count.checked += 1;
        if (checked.alive) count.alive += 1;
      }
    }
    logger.info("zalo-link-probe", { buckets });
    await pushKuma(doFetch, kumaUrl, "up", kumaMessage(buckets));
    return { ok: true, buckets };
  } catch (error) {
    // Thông báo lỗi của lib không chứa link hay secret; vẫn chỉ log tên + thông báo.
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : "unknown error";
    logger.error("zalo-link-probe failed", { stage, error: name, detail: message, buckets });
    await pushKuma(doFetch, kumaUrl, "down", `failed at ${stage}: ${name}`);
    return { ok: false, buckets, stage };
  }
}

/** Container không có IPv6: ép IPv4 cho mọi kết nối của tiến trình (gọi ở main, không gọi lúc import). */
export function preferIpv4(): void {
  setDefaultResultOrder("ipv4first");
  setDefaultAutoSelectFamily(false);
}

export async function main(deps: JobDeps = { env: process.env }): Promise<number> {
  preferIpv4();
  const result = await runLinkProbe(deps);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
