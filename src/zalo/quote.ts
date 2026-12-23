// Dựng dữ liệu trích dẫn cho zca-js từ dữ liệu thô của một tin đã lưu (spec 2026-12-22 B2). Không gọi Zalo.
import type { ZaloQuote } from "./client.js";

/**
 * Dữ liệu zca-js 2.4.0 cần để trả lời trích dẫn; null khi thiếu trường, hay khi zca-js không trích được loại tin này
 * (bình chọn `group.poll`; `webchat` mà nội dung không phải chữ; nội dung rỗng hay không phải chữ/đối tượng).
 */
export function quoteFromRaw(raw: Record<string, unknown> | null | undefined): ZaloQuote | null {
  if (!raw) return null;
  const str = (value: unknown): string | null => typeof value === "string" || typeof value === "number" ? String(value) : null;
  const msgId = str(raw.msgId), cliMsgId = str(raw.cliMsgId), uidFrom = str(raw.uidFrom), msgType = str(raw.msgType), ts = str(raw.ts);
  if (!msgId || !cliMsgId || !uidFrom || !msgType || !ts) return null;
  const content = raw.content;
  if (typeof content !== "string" && (typeof content !== "object" || content === null || Array.isArray(content))) return null;
  if (msgType === "group.poll" || (msgType === "webchat" && typeof content !== "string")) return null;
  return { content, msgType, propertyExt: raw.propertyExt ?? undefined, uidFrom, msgId, cliMsgId, ts, ttl: Number(raw.ttl) || 0 };
}
