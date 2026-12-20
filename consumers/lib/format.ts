// Hàm dùng chung của các job: định dạng ngày giờ VN (24h), cắt chữ theo ký tự hiển thị, gộp thread và tin của nhiều nhãn.
import type { GatewayMessage, GatewayThread } from "./gateway.js";

export const TIME_ZONE = "Asia/Ho_Chi_Minh";
/** Cửa sổ 24 giờ của các báo cáo sáng. */
export const WINDOW_MS = 24 * 60 * 60 * 1000;

const parts = (date: Date, withTime: boolean): Record<string, string> => {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" as const } : {}),
  });
  return Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
};

/** `dd/MM/yyyy` giờ VN. */
export function formatDayVN(date: Date): string {
  const p = parts(date, false);
  return `${p.day}/${p.month}/${p.year}`;
}

/** `dd/MM/yyyy HH:mm` giờ VN, 24h. */
export function formatDateTimeVN(date: Date): string {
  const p = parts(date, true);
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

/** `HH:mm` giờ VN. */
export function formatTimeVN(date: Date): string {
  const p = parts(date, true);
  return `${p.hour}:${p.minute}`;
}

const segmenter = new Intl.Segmenter("vi", { granularity: "grapheme" });

/** Cắt tối đa `limit` code point, chỉ cắt ở ranh giới ký tự hiển thị (không tách emoji ghép hay dấu). */
export function truncateCodePoints(value: string, limit: number): string {
  const text = value.normalize("NFC");
  if ([...text].length <= limit) return text;
  let out = "";
  let count = 0;
  for (const { segment } of segmenter.segment(text)) {
    const size = [...segment].length;
    if (count + size > limit) break;
    out += segment;
    count += size;
  }
  return out;
}

export const byTime = (a: GatewayMessage, b: GatewayMessage): number => {
  const diff = Date.parse(a.ts) - Date.parse(b.ts);
  if (diff !== 0) return diff;
  // msg_id của Zalo là số; so như số nếu được.
  return a.msg_id.length - b.msg_id.length || (a.msg_id < b.msg_id ? -1 : a.msg_id > b.msg_id ? 1 : 0);
};

/** Gộp thread của nhiều nhãn (một thread có cả hai nhãn chỉ ra một dòng). */
export function mergeThreads(lists: readonly (readonly GatewayThread[])[]): GatewayThread[] {
  const byId = new Map<string, GatewayThread>();
  for (const list of lists) for (const thread of list) if (!byId.has(thread.id)) byId.set(thread.id, thread);
  return [...byId.values()];
}

/** Gộp tin (bỏ trùng theo msg_id), sắp tăng dần. */
export function mergeMessages(lists: readonly (readonly GatewayMessage[])[]): GatewayMessage[] {
  const byId = new Map<string, GatewayMessage>();
  for (const list of lists) for (const message of list) byId.set(message.msg_id, message);
  return [...byId.values()].sort(byTime);
}
