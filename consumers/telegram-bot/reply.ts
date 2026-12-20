// Nháp trả lời trong telegram-bot (spec 2026-12-17 §5): `/tl <tên> [| ý]`, nút chọn cuộc chat `r:<thread_id>`, nút nháp
// `o:<id>:send|ok|no|drop`, và sửa nháp bằng reply. Người gọi (main.ts) đã kiểm from.id và chat.id là chủ hộp thư trước khi vào đây.
// Phạm vi: chỉ chat riêng (mọi chat) và group mang nhãn trong phạm vi (scope.ts, nhãn `scope_tags` của profile); thread ngoài phạm vi không bao giờ được soạn nháp.
// Không gửi gì lên Zalo: nút Gửi thật chỉ gọi POST /v1/outbox/:id/send, gateway trả 409 send_disabled khi SEND_MODE khác approve.
// Log: không có gì ở đây (main.ts chỉ log số đếm). Tên chat, nháp, ý chủ hộp thư không vào log.
import { buildPickData, isThreadPickId, type DraftAction } from "../lib/callbackData.js";
import {
  confirmKeyboard,
  draftKeyboard,
  draftSummary,
  draftTexts,
  fallbackReason,
  formatConfirmMessage,
  formatDraftMessage,
  formatSentMessage,
  goneText,
  isDraftGone,
  parseReason,
  postDraft,
  threadLabel,
} from "../lib/draftMessage.js";
import type { EventSink } from "../lib/events.js";
import { ownerWords, type OwnerProfile } from "../lib/profile.js";
import { GatewayError, type FetchFn, type GatewayClient, type GatewayDraft, type GatewayThread } from "../lib/gateway.js";
import { draftReply, hasIncoming, loadReplyContext } from "../lib/reply.js";
import { inJobScope, listDirectThreads, loadScopedThreads } from "../lib/scope.js";
import { answerCallbackQuery, editMessageText, removeReplyMarkup, sendTelegram, TelegramError, type InlineKeyboard, type TelegramCallback } from "../lib/telegram.js";
import { collapse } from "./ask.js";
import { stripHonorific } from "./person.js";

/** Tối đa chừng này nút chọn cuộc chat khi /tl khớp nhiều. */
export const PICK_MAX = 8;
const PICK_BUTTON_CHARS = 40;
/** Dòng ghi ý của chủ hộp thư trong tin chọn cuộc chat ("Ý anh:"), để nút chọn đọc lại. */
export const intentLine = (owner: OwnerProfile): string => `Ý ${ownerWords(owner).call}:`;

/** Chữ của luồng nháp, theo cách xưng hô của profile. */
export function replyTexts(owner: OwnerProfile) {
  const { self, Self, call, Call } = ownerWords(owner);
  return {
    notConfigured: "Chưa bật soạn nháp.",
    noThread: `${Self} không thấy cuộc chat nào tên này trong các chat ${self} đọc được.`,
    pickHead: (count: number) => `${Self} thấy ${count} cuộc chat khớp, ${call} chọn một:`,
    pickMore: `Còn nữa, không thấy thì ${call} gõ tên rõ hơn giúp ${self}.`,
    pickNone: `${Self} thấy nhiều cuộc chat khớp, ${call} gõ tên rõ hơn giúp ${self}.`,
    picked: (name: string) => `${Self} soạn nháp cho ${name}.`,
    pickGone: `Cuộc chat này ${self} không soạn nháp được.`,
    drafting: (name: string) => `${Self} đang soạn nháp cho ${name}…`,
    noContext: `7 ngày qua chưa có ai nhắn trong cuộc chat này. ${Call} ghi thêm ý muốn nói sau dấu | giúp ${self}, ví dụ: /tl chị Hoa | hỏi lịch tuần sau`,
    draftFailed: `${Self} chưa soạn được nháp, ${call} thử lại sau.`,
    failed: `${Self} chưa làm được, ${call} thử lại sau.`,
    editGone: `Nháp này không còn chờ duyệt, ${self} không sửa được.`,
    editFailed: `${Self} chưa sửa được nháp, ${call} thử lại sau.`,
    sentAnswer: "Đã gửi",
  } as const;
}
export type ReplyTexts = ReturnType<typeof replyTexts>;

/** Lý do hiện trên tin nháp khi chủ hộp thư nhờ (/tl). */
export function askedReason(intent: string | null, owner: OwnerProfile): string {
  const { self, call, Call } = ownerWords(owner);
  return intent === null ? `${Call} nhờ ${self} soạn` : `Theo ý ${call}: ${intent}`;
}

/** Phần ngữ cảnh bot cần cho nháp; Context của main.ts thoả kiểu này. */
export type DraftCtx = Readonly<{
  env: Readonly<{ TELEGRAM_BOT_TOKEN: string }>;
  ownerId: number;
  gateway: GatewayClient;
  doFetch: FetchFn;
  now: () => Date;
  ask: ((prompt: string) => Promise<string | null>) | null;
  ownerUid: string | undefined;
  /** Chủ hộp thư, nhãn group và giọng nháp của profile. */
  owner: OwnerProfile;
  scopeTags: readonly string[];
  replyStyle: string | null;
  /** Phát `reply.draft` sau khi tin nháp đã gửi; lỗi không ném. */
  events: EventSink;
}>;

export type DraftCounts = { drafts: number; draftEdits: number; askFail: number };

const CALL_TIMEOUT_MS = 5_000;

const normalize = (value: string): string => collapse(value).normalize("NFC").toLocaleLowerCase("vi");

// ---------- Tìm cuộc chat cho /tl ----------

/**
 * Tên ⇒ các thread trong phạm vi bot. Thứ tự: GET /v1/threads?q=<tên> (rồi tên đã bỏ xưng hô nếu khác), lọc phạm vi;
 * không có ⇒ /v1/people (tên đã bỏ xưng hô) ⇒ chat riêng của từng người (thread id = uid). Bỏ trùng theo id.
 */
export async function findReplyThreads(
  gateway: Pick<GatewayClient, "searchThreads" | "listPeople" | "listThreads">,
  name: string,
  tags: readonly string[],
): Promise<GatewayThread[]> {
  const unique = (threads: readonly GatewayThread[]): GatewayThread[] => [...new Map(threads.map((thread) => [thread.id, thread] as const)).values()];
  for (const q of [...new Set([name, stripHonorific(name)])]) {
    const hits = (await gateway.searchThreads(q)).filter((thread) => inJobScope(thread, tags));
    if (hits.length > 0) return unique(hits);
  }
  const people = await gateway.listPeople(stripHonorific(name));
  if (people.length === 0) return [];
  const direct = new Map((await listDirectThreads(gateway)).map((thread) => [thread.id, thread] as const));
  return unique(people.flatMap((person) => {
    const thread = direct.get(person.uid);
    return thread ? [thread] : [];
  }));
}

export type ThreadPick = Readonly<{ type: "none" }> | Readonly<{ type: "one"; thread: GatewayThread }> | Readonly<{ type: "many"; threads: GatewayThread[] }>;

const lastAt = (thread: GatewayThread): number => {
  const at = thread.last_message_at ? Date.parse(thread.last_message_at) : Number.NaN;
  return Number.isNaN(at) ? Number.NEGATIVE_INFINITY : at;
};

/** 0 ⇒ none; 1 ⇒ one; nhiều: đúng MỘT thread trùng nguyên tên gõ (hoặc tên đã bỏ xưng hô) ⇒ one; còn lại ⇒ many, mới nhắn trước. */
export function pickReplyThread(threads: readonly GatewayThread[], name: string): ThreadPick {
  if (threads.length === 0) return { type: "none" };
  if (threads.length === 1 && threads[0] !== undefined) return { type: "one", thread: threads[0] };
  for (const wanted of [...new Set([normalize(name), normalize(stripHonorific(name))])]) {
    const exact = threads.filter((thread) => thread.name !== null && normalize(thread.name) === wanted);
    if (exact.length === 1 && exact[0] !== undefined) return { type: "one", thread: exact[0] };
  }
  return { type: "many", threads: [...threads].sort((a, b) => lastAt(b) - lastAt(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
}

/**
 * Tin chọn cuộc chat (plain text) + mỗi thread một hàng nút `r:<thread_id>` (tối đa 8, chỉ thread id là số, xem callbackData.ts).
 * Ý chủ hộp thư ghi ở dòng "Ý anh: …" để nút chọn đọc lại (bot không lưu trạng thái). Không thread nào làm nút được ⇒ không có nút.
 */
export function formatPickList(threads: readonly GatewayThread[], intent: string | null, owner: OwnerProfile): { text: string; keyboard: InlineKeyboard } {
  const texts = replyTexts(owner);
  const pickable = threads.filter((thread) => isThreadPickId(thread.id));
  if (pickable.length === 0) return { text: texts.pickNone, keyboard: [] };
  const shown = pickable.slice(0, PICK_MAX);
  const keyboard: InlineKeyboard = shown.map((thread) => {
    const label = threadLabel(thread.name);
    const short = [...label].length > PICK_BUTTON_CHARS ? `${[...label].slice(0, PICK_BUTTON_CHARS - 1).join("")}…` : label;
    return [{ text: `${short} · ${thread.type === "user" ? "chat riêng" : "group"}`, callback_data: buildPickData(thread.id) }];
  });
  const lines = [texts.pickHead(pickable.length), ...(intent === null ? [] : [`${intentLine(owner)} ${intent}`]), ...(pickable.length > shown.length ? [texts.pickMore] : [])];
  return { text: lines.join("\n"), keyboard };
}

/** Dòng "Ý anh: …" trong chữ của tin chọn cuộc chat; không có ⇒ null. */
export function parseIntentLine(text: string | null | undefined, owner: OwnerProfile): string | null {
  if (typeof text !== "string") return null;
  const head = intentLine(owner);
  const line = text.split("\n").find((item) => item.startsWith(`${head} `));
  const intent = line === undefined ? "" : collapse(line.slice(head.length));
  return intent === "" ? null : intent;
}

// ---------- Gọi Telegram ----------

async function say(ctx: DraftCtx, text: string, replyMarkup?: InlineKeyboard): Promise<void> {
  await sendTelegram({ botToken: ctx.env.TELEGRAM_BOT_TOKEN, chatId: String(ctx.ownerId), text, fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS, ...(replyMarkup && replyMarkup.length > 0 ? { replyMarkup } : {}) });
}

async function sayHtml(ctx: DraftCtx, html: string, replyMarkup: InlineKeyboard): Promise<void> {
  await sendTelegram({ botToken: ctx.env.TELEGRAM_BOT_TOKEN, chatId: String(ctx.ownerId), text: html, parseMode: "HTML", replyMarkup, fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS });
}

/** Trả lời nút. 400 (nút quá cũ / đã trả lời) bỏ qua. */
async function answer(ctx: DraftCtx, callback: TelegramCallback, text: string, showAlert = false): Promise<void> {
  try {
    await answerCallbackQuery({ botToken: ctx.env.TELEGRAM_BOT_TOKEN, callbackQueryId: callback.id, text, ...(showAlert ? { showAlert } : {}), fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof TelegramError && error.status === 400) return;
    throw error;
  }
}

/** Sửa tin chứa nút (HTML). Không truyền nút ⇒ Telegram gỡ nút. 400 (tin quá cũ, chữ không đổi) bỏ qua. */
async function editHtml(ctx: DraftCtx, messageId: number | null, html: string, replyMarkup?: InlineKeyboard): Promise<void> {
  if (messageId === null) return;
  try {
    await editMessageText({
      botToken: ctx.env.TELEGRAM_BOT_TOKEN, chatId: String(ctx.ownerId), messageId, text: html, parseMode: "HTML", fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS,
      ...(replyMarkup ? { replyMarkup } : {}),
    });
  } catch (error) {
    if (error instanceof TelegramError && error.status === 400) return;
    throw error;
  }
}

async function dropButtons(ctx: DraftCtx, messageId: number | null): Promise<void> {
  if (messageId === null) return;
  try {
    await removeReplyMarkup({ botToken: ctx.env.TELEGRAM_BOT_TOKEN, chatId: String(ctx.ownerId), messageId, fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof TelegramError && error.status === 400) return;
    throw error;
  }
}

// ---------- Soạn nháp (tốn Claude: main.ts đã xác nhận offset trước khi gọi) ----------

/**
 * Soạn và đăng một nháp cho `thread` (lý do "chủ hộp thư nhờ"). Chưa bật ⇒ báo; không có tin của người khác trong 7 ngày và không có ý ⇒ xin thêm ý,
 * không gọi Claude; Claude lỗi ⇒ lời xin lỗi (askFail). Lỗi gateway/Telegram nổi lên (người gọi báo chủ hộp thư rồi ném).
 */
async function composeAndPost(ctx: DraftCtx, thread: GatewayThread, intent: string | null, counts: DraftCounts): Promise<void> {
  const texts = replyTexts(ctx.owner);
  const ownerUid = ctx.ownerUid;
  if (ctx.ask === null || ownerUid === undefined) return say(ctx, texts.notConfigured);
  const context = await loadReplyContext(ctx.gateway, thread.id, ownerUid, ctx.now());
  if (intent === null && !hasIncoming(context, ownerUid)) return say(ctx, texts.noContext);
  await say(ctx, texts.drafting(threadLabel(thread.name)));
  const text = await draftReply({ thread, context, ownerUid, reason: "asked", intent, owner: ctx.owner, replyStyle: ctx.replyStyle }, ctx.ask);
  if (text === null) {
    counts.askFail += 1;
    return say(ctx, texts.draftFailed);
  }
  const reason = askedReason(intent, ctx.owner);
  const fallback = fallbackReason(ctx.owner);
  const draft = await postDraft(ctx.gateway, { botToken: ctx.env.TELEGRAM_BOT_TOKEN, chatId: String(ctx.ownerId), fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS }, thread, text, reason, fallback);
  counts.drafts += 1;
  await ctx.events.emit({
    type: "reply.draft",
    severity: "info",
    title: `Nháp trả lời · ${threadLabel(draft.thread_name)}`,
    summary: draftSummary(draft, reason, fallback),
    thread_id: thread.id,
    draft_id: draft.id,
    data: { reason: "asked" },
    dedupe_key: `draft:${draft.id}`,
  });
}

/** `/tl`: tìm cuộc chat ⇒ 0: báo · nhiều: nút chọn · 1: soạn nháp. Gateway lỗi ⇒ báo chủ hộp thư rồi ném lỗi. */
export async function answerReply(ctx: DraftCtx, name: string, intent: string | null, counts: DraftCounts): Promise<void> {
  const texts = replyTexts(ctx.owner);
  if (ctx.ask === null || ctx.ownerUid === undefined) return say(ctx, texts.notConfigured);
  try {
    const picked = pickReplyThread(await findReplyThreads(ctx.gateway, name, ctx.scopeTags), name);
    if (picked.type === "none") return await say(ctx, texts.noThread);
    if (picked.type === "many") {
      const list = formatPickList(picked.threads, intent, ctx.owner);
      return await say(ctx, list.text, list.keyboard);
    }
    await composeAndPost(ctx, picked.thread, intent, counts);
  } catch (error) {
    await say(ctx, texts.failed).catch(() => undefined);
    throw error;
  }
}

/**
 * Nút chọn cuộc chat `r:<thread_id>`. Thread phải nằm trong phạm vi bot (kiểm lại, không tin nút); ý chủ hộp thư đọc lại từ dòng "Ý anh:"
 * của tin chứa nút. Bỏ nút ở tin chọn rồi soạn nháp.
 */
export async function answerPick(ctx: DraftCtx, callback: TelegramCallback, threadId: string, counts: DraftCounts): Promise<void> {
  const texts = replyTexts(ctx.owner);
  try {
    const thread = (await loadScopedThreads(ctx.gateway, ctx.scopeTags)).get(threadId);
    if (thread === undefined) {
      await answer(ctx, callback, texts.pickGone);
      return;
    }
    await answer(ctx, callback, texts.drafting(threadLabel(thread.name)));
    if (callback.messageId !== null) {
      try {
        await editMessageText({ botToken: ctx.env.TELEGRAM_BOT_TOKEN, chatId: String(ctx.ownerId), messageId: callback.messageId, text: texts.picked(threadLabel(thread.name)), fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS });
      } catch (error) {
        if (!(error instanceof TelegramError && error.status === 400)) throw error;
      }
    }
    await composeAndPost(ctx, thread, parseIntentLine(callback.messageText, ctx.owner), counts);
  } catch (error) {
    await say(ctx, texts.failed).catch(() => undefined);
    throw error;
  }
}

// ---------- Nút nháp và sửa nháp (không tốn Claude) ----------

export type DraftOutcome = "handled" | "gone";

/**
 * Nút `o:<id>:<action>` trên tin nháp hoặc tin xác nhận.
 * - send ⇒ tin xác nhận + [Gửi thật][Thôi] · no ⇒ trả lại tin nháp · drop ⇒ reject, "Đã bỏ nháp." (không nút)
 * - ok ⇒ /send: send_disabled ⇒ hộp báo "Nút Gửi đang tắt…" + trả lại tin nháp đủ nút; 200 ⇒ "Đã gửi lúc HH:mm cho …" (không nút);
 *   lỗi khác ⇒ hộp báo "Gửi không được, nháp vẫn giữ." + trả lại tin nháp; lỗi mạng/5xx còn ném lên để Kuma biết.
 * Nháp không còn ở `draft` (404, invalid_state, trạng thái khác) ⇒ câu ngắn, bỏ nút.
 */
export async function handleDraftButton(ctx: DraftCtx, callback: TelegramCallback, id: string, action: DraftAction): Promise<DraftOutcome> {
  const fallback = fallbackReason(ctx.owner);
  const texts = draftTexts(ctx.owner);
  const reason = parseReason(callback.messageText, fallback);
  const gone = async (status: GatewayDraft["status"] | null): Promise<DraftOutcome> => {
    await answer(ctx, callback, goneText(status, texts));
    await editHtml(ctx, callback.messageId, goneText(status, texts));
    return "gone";
  };
  let draft: GatewayDraft;
  try {
    draft = await ctx.gateway.getDraft(id);
  } catch (error) {
    if (isDraftGone(error)) return gone(null);
    throw error;
  }
  if (draft.status !== "draft") return gone(draft.status);
  const restore = (): Promise<void> => editHtml(ctx, callback.messageId, formatDraftMessage(draft, reason, fallback), draftKeyboard(draft));

  if (action === "send") {
    await answer(ctx, callback, texts.confirmAsk);
    await editHtml(ctx, callback.messageId, formatConfirmMessage(draft, reason, fallback), confirmKeyboard(draft.id));
    return "handled";
  }
  if (action === "no") {
    await answer(ctx, callback, texts.kept);
    await restore();
    return "handled";
  }
  if (action === "drop") {
    try {
      await ctx.gateway.rejectDraft(draft.id);
    } catch (error) {
      if (isDraftGone(error)) return gone(null);
      throw error;
    }
    await answer(ctx, callback, texts.dropped);
    await editHtml(ctx, callback.messageId, texts.dropped);
    return "handled";
  }
  // action === "ok": gửi thật.
  let result: Awaited<ReturnType<GatewayClient["sendDraft"]>>;
  try {
    result = await ctx.gateway.sendDraft(draft.id);
  } catch (error) {
    if (isDraftGone(error)) return gone(null);
    if (!(error instanceof GatewayError)) throw error;
    await answer(ctx, callback, texts.sendFailed, true);
    await restore();
    // 4xx có mã (rate_limited, no_recent_incoming…) là chuyện nghiệp vụ; mạng hỏng hay 5xx thì để Kuma biết.
    if (error.status === undefined || error.status >= 500) throw error;
    return "handled";
  }
  if (result.status === "send_disabled") {
    await answer(ctx, callback, texts.sendDisabled, true);
    await restore();
    return "handled";
  }
  await answer(ctx, callback, replyTexts(ctx.owner).sentAnswer);
  await editHtml(ctx, callback.messageId, formatSentMessage(result.draft, ctx.now()));
  return "handled";
}

/**
 * Reply vào tin nháp: PATCH chữ mới ⇒ gửi tin nháp mới đủ nút (giữ lý do của tin cũ) ⇒ gỡ nút ở tin cũ.
 * Nháp không còn ở `draft` ⇒ báo ngắn, gỡ nút tin cũ. Lỗi gateway khác ⇒ báo chủ hộp thư rồi ném lỗi.
 */
export async function handleDraftEdit(
  ctx: DraftCtx,
  edit: Readonly<{ id: string; text: string; replyToMessageId: number | null; reason: string }>,
): Promise<DraftOutcome> {
  const texts = replyTexts(ctx.owner);
  let draft: GatewayDraft;
  try {
    draft = await ctx.gateway.updateDraft(edit.id, edit.text);
  } catch (error) {
    if (isDraftGone(error)) {
      await say(ctx, texts.editGone);
      await dropButtons(ctx, edit.replyToMessageId);
      return "gone";
    }
    await say(ctx, texts.editFailed).catch(() => undefined);
    throw error;
  }
  await sayHtml(ctx, formatDraftMessage(draft, edit.reason, fallbackReason(ctx.owner)), draftKeyboard(draft));
  await dropButtons(ctx, edit.replyToMessageId);
  return "handled";
}
