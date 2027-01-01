// Chat riêng có tin cuối chỉ là lời cảm ơn hay thẻ của Zalo, nhưng trước đó người kia đã hỏi hay nhờ mà chủ hộp thư chưa trả lời ⇒ vẫn là chờ.
// Dùng chung cho telegram-alert và telegram-evening. Không log, không giữ nội dung.
import { isAckOnly } from "./ack.js";
import { callKind, heardText } from "./contact.js";
import type { GatewayClient, GatewayMessage } from "./gateway.js";

/** Tìm câu hỏi chưa trả lời trong chừng này giờ trước tin cuối. */
export const QUESTION_LOOKBACK_MS = 72 * 60 * 60 * 1000;

const END = "(?:\\s+(?:ạ|a|anh|chị|em|e|c|cô|chú|bạn|vậy|nhỉ|ta|nè))*[\\s.!…]*$";
const ASK_RE = new RegExp([
  "\\?",
  "(?<!\\p{L})(?:bao nhiêu|bao giờ|khi nào|lúc nào|thế nào|như nào|ở đâu|báo giá|giúp|nhờ|cho (?:em|e|anh|a|chị|c|mình) (?:xin|hỏi))(?!\\p{L})",
  `(?<!\\p{L})(?:có|được|đc|dc)(?!\\p{L}).*(?<!\\p{L})(?:không|ko|k|hông|hok)${END}`,
  `(?<!\\p{L})chưa${END}`,
].join("|"), "iu");

/** Nghe như đang hỏi hay nhờ. Chỉ dùng khi tin cuối là xác nhận; tin cuối khác thì luôn tính là chờ. */
export const asksSomething = (text: string): boolean => ASK_RE.test(text.normalize("NFC"));

/** Có câu hỏi của người kia từ sau lần cuối chủ hộp thư nhắn hay hai bên nói chuyện qua điện thoại không. */
export function openQuestion(messages: readonly GatewayMessage[], ownerUid: string): boolean {
  const settled = messages.findLastIndex((message) => message.sender_uid === ownerUid || callKind(message) === "answered");
  return messages.slice(settled + 1).some((message) =>
    !message.recalled_at && callKind(message) === null && !isAckOnly(message) && asksSomething(heardText(message) ?? message.text ?? ""));
}

/** Tin cuối là xác nhận của người kia: đọc ngược 72 giờ xem còn câu hỏi bỏ ngỏ không. Tin cuối loại khác ⇒ false, không gọi gateway. */
export async function askedBeforeAck(gateway: Pick<GatewayClient, "listThreadMessages">, last: GatewayMessage | null, ownerUid: string): Promise<boolean> {
  if (last === null || last.sender_uid === ownerUid || !isAckOnly(last) || callKind(last) === "answered") return false;
  return openQuestion(await gateway.listThreadMessages(last.thread_id, new Date(Date.parse(last.ts) - QUESTION_LOOKBACK_MS).toISOString()), ownerUid);
}
