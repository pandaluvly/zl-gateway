// Lọc trước và sau khi máy TỰ soạn nháp trả lời (telegram-alert, spec 2027-01-01). Không áp cho /tl: chủ hộp thư đã nhờ thì luôn soạn.
// Phần thuần, không log, không giữ nội dung.
import { isAckOnly } from "./ack.js";
import { callKind, heardText, isVoice } from "./contact.js";
import type { GatewayMessage } from "./gateway.js";
import { cleanDraft, type ReplyContext } from "./reply.js";

/** Thẻ do Zalo tự gửi (báo sinh nhật…), không phải người kia nhắn. */
const SYSTEM_CARD = "chat.ecard";

/** Tin xác nhận phải có ít nhất một từ ở đây… */
const ACK_WORDS = new Set(["ok", "oke", "okie", "oki", "okay", "okela", "uki", "uk", "uh", "ừ", "ừm", "um", "dạ", "vâng", "ơn", "thanks", "thank", "thks", "tks", "camon"]);
/** …và mọi từ còn lại chỉ là từ đệm, cách xưng hô. Có từ lạ ⇒ để Claude xét. */
const FILLER_WORDS = new Set(["ạ", "a", "anh", "e", "em", "c", "chị", "cô", "chú", "b", "bạn", "mình", "nha", "nhé", "nhe", "nghe", "cảm", "cám", "you", "nhiều", "lắm", "rồi", "r"]);

/** Rộng hơn isAckOnly: "Dạ em cảm ơn ạ", "dạaa", "uki nha". Có dấu hỏi thì không tính là xác nhận. */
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

/** Tin có chữ (hay lời thoại máy nghe được) mà một câu trả lời có thể bám vào. */
function hasSubstance(message: GatewayMessage): boolean {
  if (message.recalled_at || message.type === SYSTEM_CARD || callKind(message) !== null || isAckOnly(message)) return false;
  const text = (isVoice(message) ? heardText(message) : message.text)?.trim() ?? "";
  return /[\p{L}\p{N}?]/u.test(text) && !isPoliteAck(text);
}

/** Tin của người khác từ sau lần cuối chủ hộp thư nhắn hay hai bên nói chuyện qua điện thoại. */
export function unansweredTail(context: ReplyContext, ownerUid: string): readonly GatewayMessage[] {
  const last = context.recent.findLastIndex((message) => message.sender_uid === ownerUid || callKind(message) === "answered");
  return context.recent.slice(last + 1);
}

/** Có gì để trả lời không. false ⇒ không gọi Claude: chỉ có cảm ơn, sticker, thẻ sinh nhật, gọi nhỡ, ảnh không chữ, hoặc chủ đã trả lời. */
export const worthDrafting = (context: ReplyContext, ownerUid: string): boolean => unansweredTail(context, ownerUid).some(hasSubstance);

/** `null`: Claude lỗi hoặc trả sai dạng. `none`: không nên có nháp. */
export type AutoDraft = Readonly<{ kind: "draft"; text: string }> | Readonly<{ kind: "none" }> | null;

/**
 * Đọc kết quả của prompt tự soạn: `KHÔNG` hoặc `NHÁP: <chữ>`. Mở đầu kiểu khác ⇒ null.
 * Nháp còn chỗ trống `[…]` không gửi được ngay ⇒ none. Nháp có dòng trống thường là kèm lời giải thích ⇒ null.
 */
export function parseAutoDraft(result: string | null): AutoDraft {
  if (result === null) return null;
  const answer = result.normalize("NFC").trim();
  // Mở đầu bằng KHÔNG thì có giải thích thêm hay không cũng là không có nháp.
  if (/^KHÔNG(?![\p{L}\p{N}])/iu.test(answer)) return { kind: "none" };
  const body = /^NHÁP\s*[:：]\s*([\s\S]+)$/iu.exec(answer)?.[1];
  const text = body === undefined ? null : cleanDraft(body);
  if (text === null || /\n\s*\n/.test(text)) return null;
  return /\[[^\]]*\]/u.test(text) ? { kind: "none" } : { kind: "draft", text };
}
