// Lọc trước và sau khi máy TỰ soạn nháp trả lời (telegram-alert, spec 2027-01-01). Không áp cho /tl: chủ hộp thư đã nhờ thì luôn soạn.
// Phần thuần, không log, không giữ nội dung.
import { isAckOnly } from "./ack.js";
import { callKind, heardText, isVoice } from "./contact.js";
import type { GatewayMessage } from "./gateway.js";
import { cleanDraft, type ReplyContext } from "./reply.js";

/** Tin có chữ (hay lời thoại máy nghe được) mà một câu trả lời có thể bám vào. */
function hasSubstance(message: GatewayMessage): boolean {
  if (message.recalled_at || callKind(message) !== null || isAckOnly(message)) return false;
  const text = (isVoice(message) ? heardText(message) : message.text)?.trim() ?? "";
  return /[\p{L}\p{N}?]/u.test(text);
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
