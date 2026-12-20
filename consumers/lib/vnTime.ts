// Ngày giờ theo lịch Việt Nam. Việt Nam không có giờ mùa hè nên múi giờ cố định +07:00:
// tính bằng số học, không phụ thuộc dữ liệu ICU.
export const VN_OFFSET = "+07:00";
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/;

/** Ngày `YYYY-MM-DD` theo lịch VN của một thời điểm. */
export function isoDayVN(date: Date): string {
  return new Date(date.getTime() + VN_OFFSET_MS).toISOString().slice(0, 10);
}

/** `YYYY-MM-DDTHH:mm:00+07:00` của một thời điểm (giờ VN). */
export function toVnIso(date: Date): string {
  return `${new Date(date.getTime() + VN_OFFSET_MS).toISOString().slice(0, 16)}:00${VN_OFFSET}`;
}

/** `YYYY-MM-DD` hợp lệ theo lịch (không nhận 2026-02-30). */
export function isValidIsoDay(value: string): boolean {
  const match = ISO_DAY.exec(value);
  if (!match) return false;
  const [, year, month, day] = match.map(Number) as [number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Cộng `days` ngày vào một ngày `YYYY-MM-DD`. */
export function addDaysIso(day: string, days: number): string {
  if (!isValidIsoDay(day)) throw new RangeError("invalid ISO day");
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Số ngày lịch từ `from` tới `to` (cả hai `YYYY-MM-DD`); `to` sau `from` ⇒ số dương. */
export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/**
 * Giờ địa phương VN `YYYY-MM-DDTHH:mm` (nhận thêm `:ss` hoặc dấu cách thay `T`) ⇒ thời điểm.
 * Không hợp lệ (sai lịch, giờ ngoài 00:00–23:59, có múi giờ/`Z`) ⇒ null.
 */
export function parseVnLocal(value: string): Date | null {
  const match = LOCAL_DATETIME.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute] = match as unknown as [string, string, string, string, string, string];
  if (!isValidIsoDay(`${year}-${month}-${day}`) || Number(hour) > 23 || Number(minute) > 59) return null;
  const at = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:00${VN_OFFSET}`);
  return Number.isNaN(at) ? null : new Date(at);
}
