// Cuộc gọi và tin thoại trong dữ liệu Zalo (spec 2026-12-27). Zalo gửi cuộc gọi về như một tin `chat.recommended`:
// `action` là `recommened.misscall` (không ai nghe) hoặc `recommened.calltime` (đã nói chuyện), người gửi tin là người gọi.
// Chữ của tin cuộc gọi là mã nội bộ của Zalo ("sendBubbleMessage"), nên không bao giờ dùng làm nội dung.
import type { GatewayMessage } from "./gateway.js";
import { neutralizeTags } from "./promptSafe.js";

type ContactFields = Pick<GatewayMessage, "type"> & Partial<Pick<GatewayMessage, "attachment" | "file" | "transcript">>;

export type CallKind = "missed" | "answered";
/** null: không phải cuộc gọi. */
export function callKind(message: ContactFields): CallKind | null {
  if (message.type !== "chat.recommended") return null;
  const action = message.attachment?.action;
  return action === "recommened.misscall" ? "missed" : action === "recommened.calltime" ? "answered" : null;
}

export const isVoice = (message: ContactFields): boolean => message.type === "chat.voice";

/** Số giây của tin thoại; null khi Zalo không cho biết. */
export function voiceSeconds(message: ContactFields): number | null {
  const seconds = isVoice(message) ? message.file?.duration : null;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
}

/** Chữ thay cho nội dung của cuộc gọi hay tin thoại khi đưa cho Claude; null: tin loại khác, giữ cách cũ. */
export function contactText(message: ContactFields & Pick<GatewayMessage, "recalled_at">): string | null {
  if (message.recalled_at) return null;
  const call = callKind(message);
  if (call !== null) return call === "missed" ? "(cuộc gọi nhỡ)" : "(cuộc gọi, hai bên đã nói chuyện)";
  if (!isVoice(message)) return null;
  const seconds = voiceSeconds(message);
  const heard = heardText(message);
  const label = seconds === null ? "tin thoại" : `tin thoại ${seconds} giây`;
  // Máy nghe có thể sai: Claude phải biết đây không phải chữ người ta gõ.
  return heard === null ? `(${label}, chưa nghe được nội dung)` : `(${label}, máy nghe) ${neutralizeTags(heard).replace(/\s+/g, " ").trim()}`;
}

/** Chữ máy nghe được từ tin thoại; null khi chưa nghe hay không có lời nào. */
export function heardText(message: ContactFields): string | null {
  return isVoice(message) && message.transcript?.trim() ? message.transcript : null;
}
