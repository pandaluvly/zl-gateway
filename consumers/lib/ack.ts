// Nhận ra tin "chỉ để xác nhận" (ok, dạ, cảm ơn, sticker, emoji…): người kia chỉ báo đã nhận, không chờ chủ hộp thư trả lời.
// Dùng chung cho nhắc chờ trả lời của telegram-alert và mục chat chờ của telegram-evening.
// Chỉ đọc kiểu tin và độ dài/khớp chữ, không log, không giữ nội dung.
import { callKind } from "./contact.js";
import type { GatewayMessage } from "./gateway.js";

/** Chữ dài hơn mức này (sau khi cắt hai đầu) thì không xét ACK_RE, chỉ xét từng từ (isPoliteAck). */
export const ACK_MAX_CHARS = 25;

/** Sticker và GIF chỉ là phản ứng; `chat.ecard` là thẻ Zalo tự gửi (báo sinh nhật…). Không cái nào cần trả lời. */
const ACK_TYPES = new Set(["chat.sticker", "chat.gif", "chat.ecard"]);

/** Tin thoại, ảnh, video, file: có thể đang nhờ việc ⇒ vẫn là chờ trả lời, kể cả khi có chữ kèm theo. */
const MEDIA_TYPE = /^(chat\.(voice|photo|video)|share\.file)/;

const ACK_RE = /^(ok|oke|okie|okay|okela|uh|uk|ừ|ừm|dạ|vâng|vâng ạ|dạ vâng|dạ ok|ok ạ|ok a|ok anh|ok em|ok e|thanks|thank you|tks|cảm ơn.*|cám ơn.*|camon.*)$/u;

// Emoji: ký tự pictograph, bộ chỉnh màu da, cờ (regional indicator), bộ chọn kiểu, ZWJ, keycap.
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u{FE0F}|\u{200D}|\u{20E3}/gu;
const EDGE_RE = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu;
const ONLY_SPACE_PUNCT_RE = /^[\s\p{P}]*$/u;

/** Tin xác nhận phải có ít nhất một từ ở đây… */
const ACK_WORDS = new Set(["ok", "oke", "okie", "oki", "okay", "okela", "uki", "uk", "uh", "ừ", "ừm", "um", "dạ", "vâng", "ơn", "thanks", "thank", "thks", "tks", "camon"]);
/** …và mọi từ còn lại chỉ là từ đệm, cách xưng hô. Có từ lạ ⇒ để Claude xét. */
const FILLER_WORDS = new Set(["ạ", "a", "anh", "e", "em", "c", "chị", "cô", "chú", "b", "bạn", "mình", "nha", "nhé", "nhe", "nghe", "cảm", "cám", "you", "nhiều", "lắm", "rồi", "r"]);

/** Rộng hơn ACK_RE: "Dạ em cảm ơn ạ", "dạaa", "uki nha". Có dấu hỏi thì không tính là xác nhận. */
export function isPoliteAck(text: string): boolean {
  if (text.includes("?")) return false;
  const words = text.normalize("NFC").toLocaleLowerCase("vi").match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const known = words.map((word) => {
    if (ACK_WORDS.has(word) || FILLER_WORDS.has(word)) return word;
    // Chữ kéo dài: "okkk" ⇒ "ok"; "dạaa" ⇒ "dạ" (chữ a lặp không mang dấu).
    const short = word.replace(/(.)\1+/gu, "$1");
    return ACK_WORDS.has(short) || FILLER_WORDS.has(short) ? short : short.replace(/(?<=[ạ])a$|(?<=[ừ])ư$/u, "");
  });
  return known.some((word) => ACK_WORDS.has(word)) && known.every((word) => ACK_WORDS.has(word) || FILLER_WORDS.has(word));
}

/** Tin chỉ để xác nhận ⇒ true. Cuộc gọi đã nói chuyện cũng vậy. Tin thu hồi, thoại, ảnh, file, cuộc gọi nhỡ, hoặc không có chữ ⇒ false. */
export function isAckOnly(message: Pick<GatewayMessage, "type" | "text" | "recalled_at" | "attachment">): boolean {
  if (message.recalled_at) return false;
  const type = message.type;
  if (type !== null && ACK_TYPES.has(type)) return true;
  // Đã nói chuyện qua điện thoại xong thì không ai còn chờ; gọi nhỡ thì vẫn chờ.
  const call = callKind(message);
  if (call !== null) return call === "answered";
  if (type !== null && MEDIA_TYPE.test(type)) return false;
  const text = message.text?.normalize("NFC").toLocaleLowerCase("vi") ?? "";
  if (text.trim() === "") return false;
  // Chỉ có emoji (có ít nhất một emoji, còn lại là khoảng trắng/dấu câu).
  if (EMOJI_RE.test(text)) {
    EMOJI_RE.lastIndex = 0;
    if (ONLY_SPACE_PUNCT_RE.test(text.replace(EMOJI_RE, ""))) return true;
  }
  EMOJI_RE.lastIndex = 0;
  // Cắt khoảng trắng, dấu câu, emoji ở hai đầu rồi so khớp trọn.
  const core = text.replace(EDGE_RE, "").replace(/\s+/g, " ");
  return core !== "" && (([...core].length <= ACK_MAX_CHARS && ACK_RE.test(core)) || isPoliteAck(text));
}
