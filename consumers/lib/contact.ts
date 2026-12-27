// Cuộc gọi và tin thoại trong dữ liệu Zalo (spec 2026-12-27). Zalo gửi cuộc gọi về như một tin `chat.recommended`:
// `action` là `recommened.misscall` (không ai nghe) hoặc `recommened.calltime` (đã nói chuyện), người gửi tin là người gọi.
// Chữ của tin cuộc gọi là mã nội bộ của Zalo ("sendBubbleMessage"), nên không bao giờ dùng làm nội dung.
import type { GatewayMessage } from "./gateway.js";

type ContactFields = Pick<GatewayMessage, "type"> & Partial<Pick<GatewayMessage, "attachment" | "file">>;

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
  return seconds === null ? "(tin thoại, chưa nghe được nội dung)" : `(tin thoại ${seconds} giây, chưa nghe được nội dung)`;
}
