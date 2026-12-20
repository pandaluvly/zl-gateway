// Tin nháp trả lời trên Telegram (spec 2026-12-17 §5.4): mẫu tin HTML, bàn phím Chép/Gửi/Bỏ và Gửi thật/Thôi, đọc lại "Mã nháp: N"
// từ chữ của tin, và đăng một nháp (POST /v1/outbox rồi gửi tin). Dùng chung cho telegram-alert và telegram-bot.
// Mọi chữ không tin được (tên chat, nháp, lý do) đều escape HTML; nháp nằm trong <code> để chạm là chép.
// Không gửi gì lên Zalo: nút Gửi chỉ gọi POST /v1/outbox/:id/send, gateway tự chặn khi SEND_MODE khác approve.
import { buildCallbackData } from "./callbackData.js";
import { GatewayError, type FetchFn, type GatewayClient, type GatewayDraft, type GatewayThread } from "./gateway.js";
import { ownerWords, type OwnerProfile } from "./profile.js";
import { clampChars } from "./reply.js";
import { sendTelegram, type InlineKeyboard } from "./telegram.js";

/** Nút Chép (`copy_text`) chỉ khi nháp ≤ 256 ký tự (giới hạn của Bot API). Dài hơn: chủ hộp thư chạm khung chữ để chép. */
export const COPY_TEXT_LIMIT = 256;
export const THREAD_LABEL_LIMIT = 80;
export const REASON_TEXT_LIMIT = 120;
const UNNAMED_THREAD = "(chưa có tên)";

export const DRAFT_TITLE = "Nháp trả lời";
export const CONFIRM_TITLE = "Gửi tin này cho";
export const DRAFT_ID_LABEL = "Mã nháp";
export const EDIT_HINT = "Sửa: trả lời tin này bằng nội dung mới.";
/** Lý do khi không đọc lại được từ tin cũ, theo cách gọi chủ hộp thư. */
export const fallbackReason = (owner: OwnerProfile): string => `Nháp chờ ${ownerWords(owner).call} duyệt`;

/** Chữ ngắn của các nút nháp, theo cách xưng hô của profile. */
export function draftTexts(owner: OwnerProfile) {
  const w = ownerWords(owner);
  return {
    sendDisabled: `Nút Gửi đang tắt. ${w.Call} bấm Chép rồi gửi trên Zalo giúp ${w.self}.`,
    sendFailed: "Gửi không được, nháp vẫn giữ.",
    dropped: "Đã bỏ nháp.",
    gone: "Nháp này không còn.",
    goneSent: "Nháp này đã gửi rồi.",
    goneRejected: "Nháp này đã bỏ rồi.",
    goneFailed: `Nháp này gửi lỗi từ trước, ${w.self} không làm tiếp được.`,
    confirmAsk: `${w.Call} xem lại rồi bấm Gửi thật`,
    kept: "Đã giữ nháp",
  } as const;
}
export type DraftTexts = ReturnType<typeof draftTexts>;

export const escapeHtml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

/** Tên chat hiện trên Telegram: một dòng, ≤ 80 ký tự, trống ⇒ "(chưa có tên)". Chưa escape. */
export const threadLabel = (name: string | null | undefined): string => clampChars(oneLine(name ?? ""), THREAD_LABEL_LIMIT).trim() || UNNAMED_THREAD;

/** Lý do một dòng, ≤ 120 ký tự, viết hoa chữ đầu. Chưa escape. */
export function reasonLabel(reason: string, fallback: string): string {
  const text = clampChars(oneLine(reason), REASON_TEXT_LIMIT).trim();
  return text === "" ? fallback : text.charAt(0).toLocaleUpperCase("vi") + text.slice(1);
}

type DraftView = Pick<GatewayDraft, "id" | "text" | "thread_name">;

/** Mẫu tin nháp §5.4 (HTML). */
export function formatDraftMessage(draft: DraftView, reason: string, fallback: string): string {
  return [
    `${DRAFT_TITLE} · ${escapeHtml(threadLabel(draft.thread_name))}`,
    escapeHtml(reasonLabel(reason, fallback)),
    "",
    `<code>${escapeHtml(draft.text)}</code>`,
    "",
    `${DRAFT_ID_LABEL}: ${draft.id} · ${EDIT_HINT}`,
  ].join("\n");
}

/** Bước xác nhận của nút Gửi (HTML). Giữ dòng lý do và mã nháp để Thôi trả lại đúng tin cũ, và reply vẫn sửa được. */
export function formatConfirmMessage(draft: DraftView, reason: string, fallback: string): string {
  return [
    `${CONFIRM_TITLE} ${escapeHtml(threadLabel(draft.thread_name))}?`,
    escapeHtml(reasonLabel(reason, fallback)),
    "",
    `<code>${escapeHtml(draft.text)}</code>`,
    "",
    `${DRAFT_ID_LABEL}: ${draft.id}`,
  ].join("\n");
}

/** "Đã gửi lúc HH:mm cho <tên chat>." (HTML, giờ VN). */
export function formatSentMessage(draft: Pick<GatewayDraft, "thread_name" | "sent_at">, now: Date): string {
  const at = draft.sent_at && !Number.isNaN(Date.parse(draft.sent_at)) ? new Date(draft.sent_at) : now;
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  return `Đã gửi lúc ${time} cho ${escapeHtml(threadLabel(draft.thread_name))}.`;
}

/** Nháp không còn ở `draft`: câu ngắn theo trạng thái (không biết trạng thái ⇒ "không còn"). */
export function goneText(status: GatewayDraft["status"] | null, texts: DraftTexts): string {
  if (status === "sent" || status === "approved") return texts.goneSent;
  if (status === "rejected") return texts.goneRejected;
  if (status === "failed") return texts.goneFailed;
  return texts.gone;
}

/** Bản chữ thường (không HTML) của tin nháp, làm `summary` cho sự kiện `reply.draft`. */
export function draftSummary(draft: DraftView, reason: string, fallback: string): string {
  return [`${DRAFT_TITLE} · ${threadLabel(draft.thread_name)}`, reasonLabel(reason, fallback), "", draft.text].join("\n");
}

/** Hàng nút của tin nháp: [Chép] (chỉ khi nháp ≤ 256 ký tự) [Gửi] [Bỏ]. */
export function draftKeyboard(draft: Pick<GatewayDraft, "id" | "text">): InlineKeyboard {
  const copy = [...draft.text].length <= COPY_TEXT_LIMIT && draft.text.length <= COPY_TEXT_LIMIT && draft.text.length > 0
    ? [{ text: "Chép", copy_text: { text: draft.text } }]
    : [];
  return [[
    ...copy,
    { text: "Gửi", callback_data: buildCallbackData("o", draft.id, "send") },
    { text: "Bỏ", callback_data: buildCallbackData("o", draft.id, "drop") },
  ]];
}

/** Hàng nút của bước xác nhận: [Gửi thật] [Thôi]. */
export function confirmKeyboard(id: string): InlineKeyboard {
  return [[
    { text: "Gửi thật", callback_data: buildCallbackData("o", id, "ok") },
    { text: "Thôi", callback_data: buildCallbackData("o", id, "no") },
  ]];
}

const DRAFT_ID_RE = new RegExp(`${DRAFT_ID_LABEL}:\\s*(\\d{1,18})(?!\\d)`, "gu");

/**
 * "Mã nháp: N" trong chữ (plain) của một tin bot đã gửi; không có ⇒ null.
 * Lấy lần khớp CUỐI: dòng mã thật luôn nằm sau chữ nháp, còn chữ nháp (do Claude viết từ tin Zalo) có thể lỡ chứa "Mã nháp: 999".
 */
export function parseDraftId(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  return [...text.matchAll(DRAFT_ID_RE)].at(-1)?.[1] ?? null;
}

/** Dòng lý do (dòng 2) của tin nháp hoặc tin xác nhận do bot gửi; tin khác hay dòng trống ⇒ `fallback` (fallbackReason của profile). */
export function parseReason(text: string | null | undefined, fallback: string): string {
  if (typeof text !== "string") return fallback;
  const lines = text.split("\n");
  const head = lines[0] ?? "";
  if (!head.startsWith(`${DRAFT_TITLE} ·`) && !head.startsWith(`${CONFIRM_TITLE} `)) return fallback;
  const reason = oneLine(lines[1] ?? "");
  return reason === "" ? fallback : reason;
}

export type TelegramTarget = Readonly<{ botToken: string; chatId: string; fetch?: FetchFn; timeoutMs?: number }>;

/**
 * Tạo nháp ở gateway (source `llm`) rồi gửi tin nháp đủ nút. Gửi Telegram lỗi ⇒ bỏ nháp vừa tạo (cố hết sức, không để nháp mồ côi
 * chặn lượt sau 6 giờ) rồi ném lỗi. Lỗi gateway nổi lên cho người gọi.
 */
export async function postDraft(
  gateway: Pick<GatewayClient, "createDraft" | "rejectDraft">,
  telegram: TelegramTarget,
  thread: Pick<GatewayThread, "id">,
  text: string,
  reason: string,
  fallback: string,
): Promise<GatewayDraft> {
  const draft = await gateway.createDraft({ thread_id: thread.id, text, source: "llm" });
  try {
    await sendTelegram({
      botToken: telegram.botToken,
      chatId: telegram.chatId,
      text: formatDraftMessage(draft, reason, fallback),
      parseMode: "HTML",
      replyMarkup: draftKeyboard(draft),
      ...(telegram.fetch ? { fetch: telegram.fetch } : {}),
      ...(telegram.timeoutMs ? { timeoutMs: telegram.timeoutMs } : {}),
    });
  } catch (error) {
    await gateway.rejectDraft(draft.id).catch(() => undefined);
    throw error;
  }
  return draft;
}

/** Lỗi gateway nghĩa là nháp không còn để thao tác (404, hoặc 409 invalid_state). */
export const isDraftGone = (error: unknown): error is GatewayError =>
  error instanceof GatewayError && (error.status === 404 || (error.status === 409 && error.code === "invalid_state"));
