// Phần thuần của job zalo-link-probe (spec 2026-12-17 §3): mốc tuổi, khoảng thời gian của từng mốc, chọn mẫu link từ một trang tin,
// gom số đếm. Không gọi mạng, không log. Không giữ hay trả nội dung tin; link chỉ đi tới bước kiểm, không ra log.
import { mediaHref } from "../lib/zaloMedia.js";

export const AGE_BUCKETS_DAYS = [1, 3, 7, 14, 21, 30, 45, 60, 90, 120, 180] as const;
export const SAMPLE_PER_BUCKET = 5;
/** Số trang /v1/messages tối đa mỗi mốc (mỗi trang 500 tin): đủ gặp vài ảnh/file mà không quét cả ngày tin. */
export const MAX_PAGES_PER_BUCKET = 4;
export const PAGE_SIZE = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

export type Range = Readonly<{ start: number; end: number }>;

/** Mốc `age` ngày: tin trong `[now − (age+1) ngày, now − age ngày)`. */
export function bucketRange(now: Date, ageDays: number): Range {
  return { start: now.getTime() - (ageDays + 1) * DAY_MS, end: now.getTime() - ageDays * DAY_MS };
}

export type SampleMessage = Readonly<{ msg_id: string; ts: string; type: string | null; recalled_at: string | null; attachment?: unknown }>;

/**
 * Thêm vào `picked` link của tin ảnh/file (có `attachment.href` hợp lệ) nằm trong `range`, tới đủ `limit`; bỏ trùng theo msg_id.
 * Trả `passed = true` khi trang đã có tin từ `range.end` trở đi (tin tăng dần ⇒ khỏi đọc trang sau).
 */
export function collectSamples(
  page: readonly SampleMessage[],
  range: Range,
  picked: Map<string, string>,
  limit = SAMPLE_PER_BUCKET,
): { passed: boolean } {
  let passed = false;
  for (const message of page) {
    const ts = Date.parse(message.ts);
    if (Number.isNaN(ts)) continue;
    if (ts >= range.end) {
      passed = true;
      continue;
    }
    if (ts < range.start || picked.size >= limit || picked.has(message.msg_id)) continue;
    const href = mediaHref(message);
    if (href !== null) picked.set(message.msg_id, href);
  }
  return { passed };
}

export type BucketCount = { checked: number; alive: number };
export type Summary = Record<string, BucketCount>;

/** `{ "1": {checked, alive}, "3": … }` theo đúng thứ tự mốc; mốc chưa có mẫu ⇒ 0/0. */
export function emptySummary(): Summary {
  return Object.fromEntries(AGE_BUCKETS_DAYS.map((age) => [String(age), { checked: 0, alive: 0 }]));
}

/** Chuỗi ngắn cho Kuma: `1d=5/5 3d=4/5 …` (chỉ số đếm). */
export function kumaMessage(summary: Summary): string {
  return AGE_BUCKETS_DAYS.map((age) => {
    const count = summary[String(age)] ?? { checked: 0, alive: 0 };
    return `${age}d=${count.alive}/${count.checked}`;
  }).join(" ");
}
