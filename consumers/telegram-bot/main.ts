// Job nhận nút Telegram: Coolify Scheduled Task mỗi phút (`* * * * *` UTC):
// `node dist-consumers/consumers/telegram-bot/main.js`. Mỗi lượt long-poll getUpdates trong 30 giây đầu (≤ 25 giây mỗi lần)
// rồi thoát; nếu lỡ chồng lượt thì vẫn an toàn (409 dừng êm, nút idempotent), nên nút được xử lý gần như ngay. Không lưu trạng thái: Telegram giữ offset.
//
// Bảo mật: chỉ xử lý callback_query có from.id VÀ message.chat.id đều bằng DIGEST_TELEGRAM_CHAT_ID (chat riêng của chủ hộp thư).
// Mọi update khác (người lạ, chat lạ, tin nhắn thường) bị bỏ và chỉ đếm; không trả lời để không lộ gì cho người lạ.
// Gateway: PATCH /v1/tasks/:id (quyền `tasks`) và /v1/outbox (quyền `outbox`, nháp trả lời). Log chỉ số đếm: không nội dung, không id người, không secret.
// Nút "Tạo lịch": khi đủ 4 biến Calendar thì lấy token WIF (subject `telegram-bot`, scope calendar.events), tạo sự kiện ở lịch của chủ hộp thư
// (id sự kiện cố định theo id việc nên bấm hai lần không tạo hai lịch), rồi PATCH việc `done` kèm calendar_event_id và sửa tin đề xuất.
//
// Hỏi đáp (spec 2026-12-14): tin nhắn chữ của chủ hộp thư (from.id VÀ chat.id đều là chủ hộp thư, 2–500 ký tự) là một câu hỏi về tin Zalo.
// Mỗi lượt tối đa MỘT câu: gặp câu đầu tiên thì dừng nhận update mới, XÁC NHẬN offset ngay (409 ⇒ lượt khác sẽ nhận, lượt này không làm gì),
// rồi mới gọi Claude (tìm từ khoá), /v1/search, Claude (trả lời) và gửi câu trả lời; xong thì thoát, không poll tiếp.
// Câu hỏi và nội dung tin KHÔNG vào log; chỉ có số đếm questions/answered/ask_fail.
//
// Lệnh tốn Claude (spec 2026-12-14 mục 2, 3): `/viec <nội dung>` (addTask.ts) và `/nguoi <tên>` (person.ts) đi CHUNG khung với câu hỏi:
// tối đa MỘT lệnh tốn Claude mỗi lượt (câu hỏi, /viec, /nguoi tranh chung một suất; cái đầu tiên thắng, cái sau chờ lượt sau),
// xác nhận offset trước khi gọi Claude, quá 10 phút thì xin gõ lại. /viec lưu việc `manual` qua POST /v1/tasks (fingerprint theo update_id nên
// lệnh chạy lại không tạo hai việc); Claude lỗi hay trả JSON hỏng thì lưu thô. /nguoi: /v1/people → tin 60 ngày → Claude → hồ sơ.
// Chữ không tin được đưa vào prompt (câu lệnh, tên người, tên cuộc chat, tin) đều qua neutralizeTags. Log và Kuma chỉ có số đếm (tasks_added, profiles).
//
// Nháp trả lời (spec 2026-12-17 §5, reply.ts): `/tl <tên> [| ý]` và nút chọn cuộc chat `r:<thread_id>` là lệnh tốn Claude (chung suất,
// xác nhận offset trước khi gọi Claude). Nút nháp `o:<id>:send|ok|no|drop` và reply sửa nháp không tốn Claude, xử lý ngay trong vòng poll.
// Không gửi gì lên Zalo: Gửi thật chỉ gọi POST /v1/outbox/:id/send, gateway chặn khi SEND_MODE khác approve. Đếm drafts, draft_edits.
// Sự kiện (spec 2026-12-17 §3): mỗi tin nháp đã gửi ⇒ `reply.draft`; lỗi phát không làm hỏng lượt, Kuma đếm event_ok / event_fail / event_off.
// Chủ hộp thư (tên, cách xưng hô), nhãn group, giọng nháp: profile (JOBS_PROFILE); sai ⇒ lượt dừng ở stage profile.
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { logger } from "../../src/logger.js";
import { parseCallbackData, type CallbackAction } from "../lib/callbackData.js";
import { CalendarError, createCalendarEvent } from "../lib/calendar.js";
import { buildIcs } from "../lib/ics.js";
import { runClaude } from "../lib/claude.js";
import { fallbackReason } from "../lib/draftMessage.js";
import { createGatewayClient, GatewayError, PEOPLE_PAGE, type FetchFn, type GatewayClient, type GatewayMessage, type GatewayTask, type GatewayThread } from "../lib/gateway.js";
import { createEventSink, NO_EVENTS, type EventSink } from "../lib/events.js";
import { loadProfile, ownerWords, type OwnerProfile, type Profile } from "../lib/profile.js";
import { loadScopedThreads } from "../lib/scope.js";
import { CALENDAR_SCOPE, getAccessToken, GoogleAuthError, wifIdentity, wifSubject } from "../lib/google.js";
import { answerCallbackQuery, editMessageText, getUpdates, sendDocument, sendTelegram, TelegramError, type InlineKeyboard, type TelegramCallback, type TelegramUpdate } from "../lib/telegram.js";
import { addDaysIso, isoDayVN } from "../lib/vnTime.js";
import { buildEventKeyboard } from "../telegram-digest/digest.js";
import { type AddTask, buildAddTaskPrompt, buildNewTask, buildTaskKeyboard, formatManualEventProposal, formatTaskAdded, parseAddTask, rawAddTask } from "./addTask.js";
import { botTexts, buildAnswerPrompt, buildPlanPrompt, classifyMessage, cleanAnswer, isClaudeIntent, isStale, mergeFound, parsePlan, SEARCH_FETCH_LIMIT, SEARCH_LIMIT, type BotTexts } from "./ask.js";
import { buildPersonPrompt, buildPersonTaskLines, formatPersonList, pickPerson, PERSON_MAX_MESSAGES, PERSON_WINDOW_MS, stripHonorific } from "./person.js";
import { answerPick, answerReply, handleDraftButton, handleDraftEdit } from "./reply.js";

const httpUrl = z.string().refine((value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
});

// Tên biến riêng (BOT_*) vì app Coolify dùng chung env với các job khác.
export const envSchema = z.object({
  GATEWAY_URL: httpUrl,
  BOT_GATEWAY_API_KEY: z.string().regex(/^zg_\S+$/),
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{20,}$/),
  /** Chat riêng của chủ hộp thư với bot: id người dùng, số dương (nhóm có id âm nên không bao giờ khớp from.id). */
  DIGEST_TELEGRAM_CHAT_ID: z.string().regex(/^\d{1,15}$/),
  BOT_KUMA_PUSH_URL: httpUrl.optional(),
  // Tạo lịch: đủ cả 4 biến thì nút "Tạo lịch" ghi thẳng vào Google Calendar; thiếu thì bot gửi file .ics.
  // Khoá, audience, GOOGLE_WIF_ISSUER và GOOGLE_WIF_KID dùng chung với sheet-daily; subject mặc định `telegram-bot`, đổi bằng GOOGLE_WIF_SUBJECT_BOT.
  // Giá trị sai dạng lộ ra lúc bấm nút (lỗi Calendar), không làm hỏng job.
  GOOGLE_WIF_PRIVATE_KEY: z.string().min(1).optional(),
  GOOGLE_WIF_AUDIENCE: z.string().min(1).optional(),
  GOOGLE_WIF_SUBJECT_BOT: z.string().optional(),
  GOOGLE_WIF_ISSUER: z.string().optional(),
  GOOGLE_WIF_KID: z.string().optional(),
  CALENDAR_SA_EMAIL: z.string().min(1).optional(),
  CALENDAR_ID: z.string().min(1).optional(),
  // Hỏi đáp: thiếu token ⇒ câu hỏi được trả lời "Chưa bật hỏi đáp". Dùng chung với sheet-daily và telegram-digest.
  CLAUDE_CODE_OAUTH_TOKEN: z.string().min(1).optional(),
  // uid Zalo của chủ hộp thư: tin có sender_uid này được ghi [<tên chủ>] khi đưa cho Claude. Thiếu ⇒ không gắn.
  OWNER_UID: z.string().regex(/^\d+$/).optional(),
});

export type JobEnv = z.infer<typeof envSchema>;

export class EnvError extends Error {
  constructor(readonly keys: string[]) {
    // Chỉ tên biến, không giá trị.
    super(`Invalid or missing env: ${keys.join(", ")}`);
    this.name = "EnvError";
  }
}

export function parseEnv(raw: Record<string, string | undefined>): JobEnv {
  const cleaned = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, value === "" ? undefined : value]));
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) throw new EnvError([...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "?")))]);
  return parsed.data;
}

/**
 * Ngân sách thời gian: lượt kế tiếp của Scheduled Task bắt đầu ở giây 60. Long-poll kết thúc trước giây 30;
 * sau giây 32 không nhận update mới; mỗi lần gọi có hạn 5 giây. Lượt thường xong xa trước giây 60.
 * Nếu lỡ chồng lượt (gateway chậm bất thường), Telegram trả 409: lượt nào gặp 409 thì dừng êm. Offset chưa
 * xác nhận thì update được giao lại cho lượt sau; xử lý lại an toàn vì mọi nút là idempotent
 * (Xong/Bỏ đặt cùng trạng thái, Mai đặt cùng ngày, Tạo lịch dùng id sự kiện cố định nên lần sau là 409 = đã có,
 * trả lời nút cũ bị Telegram từ chối 400 và được bỏ qua).
 * Nút Tạo lịch tốn nhiều lần gọi nhất (liệt kê 1, token WIF 2, tạo lịch 1, PATCH 1, trả lời 1, sửa tin 1), mỗi lần có hạn 5 giây.
 */
export const BUDGET_MS = 30_000;
/** Mỗi lần getUpdates chờ tối đa chừng này giây. */
export const POLL_MAX_SEC = 25;
/** Quá mốc này thì không bắt đầu xử lý update kế tiếp (update còn lại để lượt sau, vì offset chỉ tới update đã xử lý). */
export const HARD_STOP_MS = 32_000;
/** Mỗi lần gọi gateway/Telegram khi xử lý nút. */
export const CALL_TIMEOUT_MS = 5_000;
/** Mỗi lần gọi Claude khi hỏi đáp. */
export const CLAUDE_TIMEOUT_MS = 60_000;

/** Chữ trả lời nút, theo cách xưng hô của profile. */
export function buttonAnswers(owner: OwnerProfile) {
  const { Call, call } = ownerWords(owner);
  return {
    done: "Đã xong",
    snooze: "Hẹn mai",
    dismiss: "Đã bỏ",
    fileSent: "Đã gửi file lịch",
    fileCaption: `${Call} bấm vào file để thêm hẹn vào app lịch trên máy.`,
    created: "Đã tạo lịch",
    past: "Hẹn này đã qua",
    noTime: "Hẹn này không có giờ, chưa tạo lịch được",
    calendarFailed: `Chưa tạo được lịch, ${call} bấm lại sau`,
    gone: "Việc này không còn",
    closed: "Việc này đã đóng hoặc không còn",
    invalid: "Nút không hợp lệ",
    failed: `Chưa làm được, ${call} bấm lại sau`,
  } as const;
}
type ButtonAnswers = ReturnType<typeof buttonAnswers>;

export type JobDeps = Readonly<{
  env: Record<string, string | undefined>;
  fetch?: FetchFn;
  /** Gọi Claude cho hỏi đáp; mặc định runClaude (timeout 60 giây) với CLAUDE_CODE_OAUTH_TOKEN. Không có cả hai ⇒ chưa bật hỏi đáp. */
  ask?: (prompt: string) => Promise<string | null>;
  now?: () => Date;
  /** Profile chủ hộp thư; mặc định đọc JOBS_PROFILE trong `env`. */
  profile?: Profile;
}>;

export type JobResult = Readonly<{
  ok: boolean;
  /** Update nhận được (mọi loại). */
  updates: number;
  /** Nút đã xử lý đúng (kể cả "chưa bật tạo lịch"), /help, lệnh lạ và câu hỏi đã xác nhận. */
  handled: number;
  /** Update bị bỏ: người lạ, chat lạ, tin nhắn không hợp lệ (không chữ, ngắn quá, dài quá), loại khác. */
  ignored: number;
  /** Nút của chủ hộp thư nhưng callback_data không hợp lệ. */
  invalid: number;
  /** Việc không còn (gateway 404). */
  gone: number;
  /** Gateway lỗi khác 404, hoặc Telegram lỗi. */
  errors: number;
  /** Câu hỏi đã nhận và xác nhận offset (kể cả câu trễ, kể cả khi chưa bật hỏi đáp). */
  questions: number;
  /** Câu hỏi đã được trả lời bằng nội dung (câu trả lời của Claude, hoặc "không tìm thấy tin nào khớp"). */
  answered: number;
  /** Lần gọi Claude lỗi (timeout, thoát lỗi, trả lời hỏng). Hỏi đáp và /nguoi: chủ hộp thư nhận lời xin lỗi; /viec: việc được lưu thô. Không tính lỗi job. */
  askFail: number;
  /** Việc mới tạo bằng /viec (lệnh chạy lại trùng fingerprint không tính). */
  tasksAdded: number;
  /** Hồ sơ /nguoi đã gửi (câu trả lời của Claude; "không thấy ai", danh sách chọn, "chưa có tin" không tính). */
  profiles: number;
  /** Nháp trả lời đã tạo và gửi lên Telegram (/tl, nút chọn cuộc chat). */
  drafts: number;
  /** Nháp đã sửa bằng reply. */
  draftEdits: number;
  stage?: string;
}>;

async function pushKuma(doFetch: FetchFn, url: string | undefined, status: "up" | "down", msg: string): Promise<void> {
  if (!url) return;
  try {
    const target = new URL(url);
    target.searchParams.set("status", status);
    target.searchParams.set("msg", msg);
    const response = await doFetch(target, { signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel().catch(() => undefined);
    if (!response.ok) logger.warn("kuma push failed", { status: response.status });
  } catch {
    // URL có token: không log URL.
    logger.warn("kuma push failed", { reason: "network" });
  }
}

type Outcome = "handled" | "ignored" | "invalid" | "gone";

type CalendarConfig = Readonly<{ privateKey: string; audience: string; serviceAccountEmail: string; calendarId: string }>;

type Context = Readonly<{
  env: JobEnv;
  ownerId: number;
  gateway: GatewayClient;
  doFetch: FetchFn;
  now: () => Date;
  /** null ⇒ chưa bật tạo lịch (thiếu biến). */
  calendar: CalendarConfig | null;
  /** Token Calendar dùng lại trong cả lượt chạy (sống 10 phút, lượt chạy ≤ 40 giây). */
  calendarToken: { value?: string };
  /** null ⇒ chưa bật hỏi đáp. */
  ask: ((prompt: string) => Promise<string | null>) | null;
  ownerUid: string | undefined;
  owner: OwnerProfile;
  scopeTags: readonly string[];
  replyStyle: string | null;
  texts: BotTexts;
  answers: ButtonAnswers;
  events: EventSink;
}>;

/** Kết quả một nút: chữ trả lời, và (nếu có) chữ mới cho tin chứa nút. */
type Applied = Readonly<{ reply: string; edit?: string }>;

export const MAX_EDIT_CHARS = 4000;

/** "Tạo lịch T5, 18/12/2026 09:00 – 10:00: khảo sát · Tên thread?" ⇒ "Đã tạo lịch: T5, 18/12/2026 09:00 – 10:00: khảo sát · Tên thread". */
function createdText(oldText: string | null, prefix = "Đã tạo lịch"): string | undefined {
  const line = oldText?.replace(/\s+/g, " ").trim().replace(/^Tạo lịch\s+/, "").replace(/\?$/, "").trim();
  return line ? `${prefix}: ${[...line].slice(0, MAX_EDIT_CHARS).join("")}` : undefined;
}

async function calendarToken(ctx: Context, calendar: CalendarConfig): Promise<string> {
  if (ctx.calendarToken.value) return ctx.calendarToken.value;
  const token = await getAccessToken({
    privateKey: calendar.privateKey,
    audience: calendar.audience,
    serviceAccountEmail: calendar.serviceAccountEmail,
    subject: wifSubject({ GOOGLE_WIF_SUBJECT_BOT: ctx.env.GOOGLE_WIF_SUBJECT_BOT }, "bot"),
    identity: wifIdentity({ GOOGLE_WIF_ISSUER: ctx.env.GOOGLE_WIF_ISSUER, GOOGLE_WIF_KID: ctx.env.GOOGLE_WIF_KID }),
    scopes: [CALENDAR_SCOPE],
    fetch: ctx.doFetch,
    now: () => ctx.now().getTime(),
    timeoutMs: CALL_TIMEOUT_MS,
  });
  ctx.calendarToken.value = token;
  return token;
}

const ONE_HOUR_MS = 60 * 60 * 1000;

/**
 * Nút "Tạo lịch". Chưa nối Google Calendar ⇒ gửi file .ics để mở bằng app lịch nào cũng được. Việc không còn `open` ⇒ "đã đóng". Hẹn đã qua ⇒ bỏ hẹn.
 * Calendar lỗi ⇒ trả lời "chưa tạo được", KHÔNG PATCH, ném lỗi để lượt chạy báo down.
 */
async function createCalendar(ctx: Context, callback: TelegramCallback, id: string): Promise<Applied> {
  const calendar = ctx.calendar;
  const task = (await ctx.gateway.listTasks({ status: "open", kind: "event" })).find((item) => item.id === id);
  if (!task) return { reply: ctx.answers.closed };
  const start = task.event_start ? Date.parse(task.event_start) : Number.NaN;
  if (Number.isNaN(start)) return { reply: ctx.answers.noTime };
  if (start <= ctx.now().getTime()) {
    await ctx.gateway.updateTask(id, { status: "dismissed" });
    return { reply: ctx.answers.past };
  }
  const parsedEnd = task.event_end ? Date.parse(task.event_end) : Number.NaN;
  const end = Number.isNaN(parsedEnd) || parsedEnd <= start ? start + ONE_HOUR_MS : parsedEnd;
  // Chỉ tên cuộc chat, không chép nguyên văn tin (NĐ 13).
  const description = task.source === "manual" ? `${ownerWords(ctx.owner).Call} tự thêm` : task.thread_name ? `Từ Zalo: ${task.thread_name}` : "Từ Zalo";
  if (!calendar) {
    await sendDocument({
      botToken: ctx.env.TELEGRAM_BOT_TOKEN,
      chatId: String(ctx.ownerId),
      filename: "lich-hen.ics",
      mediaType: "text/calendar",
      content: buildIcs({ taskId: id, title: task.text, description, start: new Date(start), end: new Date(end), now: ctx.now() }),
      caption: ctx.answers.fileCaption,
      fetch: ctx.doFetch,
      timeoutMs: CALL_TIMEOUT_MS,
    }).catch(async (error: unknown) => {
      await answer(ctx, callback, ctx.answers.calendarFailed).catch(() => undefined);
      throw error;
    });
    await ctx.gateway.updateTask(id, { status: "done", done_by: "panda" });
    const edit = createdText(callback.messageText, "Đã gửi file lịch");
    return { reply: ctx.answers.fileSent, ...(edit ? { edit } : {}) };
  }
  let eventId: string;
  try {
    eventId = await createCalendarEvent({
      accessToken: await calendarToken(ctx, calendar),
      calendarId: calendar.calendarId,
      taskId: id,
      summary: task.text,
      description,
      start: new Date(start),
      end: new Date(end),
      fetch: ctx.doFetch,
      timeoutMs: CALL_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof CalendarError || error instanceof GoogleAuthError) await answer(ctx, callback, ctx.answers.calendarFailed).catch(() => undefined);
    throw error;
  }
  await ctx.gateway.updateTask(id, { status: "done", done_by: "panda", calendar_event_id: eventId });
  const edit = createdText(callback.messageText);
  return { reply: ctx.answers.created, ...(edit ? { edit } : {}) };
}

/** Trả lời nút. 400 (nút quá cũ / đã trả lời) là chuyện thường, không tính là lỗi. */
async function answer(ctx: Context, callback: TelegramCallback, text: string): Promise<void> {
  try {
    await answerCallbackQuery({ botToken: ctx.env.TELEGRAM_BOT_TOKEN, callbackQueryId: callback.id, text, fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof TelegramError && error.status === 400) return;
    throw error;
  }
}

/** Việc cần làm cho một nút việc/hẹn hợp lệ. */
async function apply(ctx: Context, callback: TelegramCallback, action: Extract<CallbackAction, { scope: "t" | "e" }>): Promise<Applied> {
  if (action.scope === "e" && action.action === "create") return createCalendar(ctx, callback, action.id);
  if (action.action === "done") {
    await ctx.gateway.updateTask(action.id, { status: "done", done_by: "panda" });
    return { reply: ctx.answers.done };
  }
  if (action.action === "snooze") {
    // Nút "Mai" trên tin cũ không được mở lại việc đã đóng: chỉ hoãn việc còn open hoặc đang snoozed.
    const live = [...(await ctx.gateway.listTasks({ status: "open", kind: "task" })), ...(await ctx.gateway.listTasks({ status: "snoozed", kind: "task" }))];
    if (!live.some((task) => task.id === action.id)) return { reply: ctx.answers.closed };
    await ctx.gateway.updateTask(action.id, { status: "snoozed", snooze_until: addDaysIso(isoDayVN(ctx.now()), 1) });
    return { reply: ctx.answers.snooze };
  }
  await ctx.gateway.updateTask(action.id, { status: "dismissed" });
  return { reply: ctx.answers.dismiss };
}

/** Sửa tin chứa nút (bỏ nút). 400 (tin quá cũ, chữ không đổi) là chuyện thường: bỏ qua. */
async function editMessage(ctx: Context, callback: TelegramCallback, text: string): Promise<void> {
  if (callback.messageId === null) return;
  try {
    await editMessageText({ botToken: ctx.env.TELEGRAM_BOT_TOKEN, chatId: String(ctx.ownerId), messageId: callback.messageId, text, fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS });
  } catch (error) {
    if (error instanceof TelegramError && error.status === 400) return;
    throw error;
  }
}

async function handleCallback(ctx: Context, callback: TelegramCallback | null): Promise<Outcome> {
  // Cả hai id phải là chủ hộp thư. Không trả lời người lạ.
  if (callback === null || callback.fromId !== ctx.ownerId || callback.chatId !== ctx.ownerId) return "ignored";
  const action = parseCallbackData(callback.data);
  if (action === null) {
    await answer(ctx, callback, ctx.answers.invalid);
    return "invalid";
  }
  // Nút chọn cuộc chat đã được vòng poll nhận như lệnh tốn Claude; tới đây là không đúng luồng.
  if (action.scope === "r") return "ignored";
  if (action.scope === "o") {
    try {
      return await handleDraftButton(ctx, callback, action.id, action.action);
    } catch (error) {
      if (error instanceof GatewayError) await answer(ctx, callback, ctx.answers.failed).catch(() => undefined);
      throw error;
    }
  }
  let applied: Applied;
  let outcome: Outcome = "handled";
  try {
    applied = await apply(ctx, callback, action);
  } catch (error) {
    // Lỗi Calendar: apply đã trả lời nút, chỉ cần để lỗi nổi lên cho Kuma.
    if (!(error instanceof GatewayError)) throw error;
    if (error.status !== 404) {
      // Báo cho chủ hộp thư biết nút chưa làm được (đừng để vòng quay chờ treo), rồi để lỗi nổi lên cho Kuma.
      await answer(ctx, callback, ctx.answers.failed).catch(() => undefined);
      throw error;
    }
    applied = { reply: ctx.answers.gone };
    outcome = "gone";
  }
  await answer(ctx, callback, applied.reply);
  if (applied.edit !== undefined) await editMessage(ctx, callback, applied.edit);
  return outcome;
}

type Counts = {
  updates: number;
  handled: number;
  ignored: number;
  invalid: number;
  gone: number;
  errors: number;
  conflicts: number;
  questions: number;
  answered: number;
  askFail: number;
  tasksAdded: number;
  profiles: number;
  drafts: number;
  draftEdits: number;
};

type Question = Readonly<{ text: string; date: number | null }>;

const usageOf = (texts: BotTexts) => ({ viec: texts.addTaskUsage, nguoi: texts.personUsage, tl: texts.replyUsage, sua: texts.editTooLong }) as const;

/** Lệnh tốn Claude đầu tiên của lượt (một câu hỏi, một /viec hoặc một /nguoi). `updateId` của /viec làm fingerprint. */
type Command =
  | Readonly<{ kind: "question"; question: Question }>
  | Readonly<{ kind: "add_task"; text: string; date: number | null; updateId: number }>
  | Readonly<{ kind: "person"; name: string; date: number | null }>
  | Readonly<{ kind: "reply"; name: string; intent: string | null; date: number | null }>
  | Readonly<{ kind: "reply_pick"; callback: TelegramCallback; threadId: string }>;

/** Nút chọn cuộc chat `r:<thread_id>` của chủ hộp thư (from.id VÀ chat.id); người lạ, chat lạ hay dữ liệu khác ⇒ null. */
function pickOf(ctx: Context, callback: TelegramCallback | null): string | null {
  if (callback === null || callback.fromId !== ctx.ownerId || callback.chatId !== ctx.ownerId) return null;
  const action = parseCallbackData(callback.data);
  return action?.scope === "r" ? action.id : null;
}

/** Gửi một tin plain text vào chat riêng của chủ hộp thư (kèm nút nếu có). */
async function say(ctx: Context, text: string, replyMarkup?: InlineKeyboard): Promise<void> {
  await sendTelegram({ botToken: ctx.env.TELEGRAM_BOT_TOKEN, chatId: String(ctx.ownerId), text, fetch: ctx.doFetch, timeoutMs: CALL_TIMEOUT_MS, ...(replyMarkup ? { replyMarkup } : {}) });
}

/** Gọi Claude; lỗi hay ngoại lệ ⇒ null (chủ hộp thư nhận lời xin lỗi, không tính lỗi job). */
async function askClaude(ctx: Context, prompt: string): Promise<string | null> {
  if (ctx.ask === null) return null;
  try {
    return await ctx.ask(prompt);
  } catch {
    return null;
  }
}

/** Tìm tin theo kế hoạch của Claude rồi gom thành `FoundMessage` kèm tên cuộc chat. Lỗi gateway nổi lên cho người gọi. */
async function searchMessages(ctx: Context, plan: ReturnType<typeof parsePlan>): Promise<{ found: ReturnType<typeof mergeFound>; names: Map<string, string | null> }> {
  const results: GatewayMessage[][] = [];
  for (const q of plan.queries) {
    results.push(await ctx.gateway.search({ q, limit: SEARCH_FETCH_LIMIT, ...(plan.from === null ? {} : { from: plan.from }), ...(plan.to === null ? {} : { to: plan.to }) }));
  }
  if (results.every((list) => list.length === 0)) return { found: [], names: new Map() };
  // Key `--all`: /v1/search không theo nhãn ⇒ tự lọc: chỉ chat riêng và group mang nhãn của bot. Lọc xong mới cắt SEARCH_LIMIT mỗi cụm.
  const scope = await loadScopedThreads(ctx.gateway, ctx.scopeTags);
  const found = mergeFound(results.map((list) => list.filter((message) => scope.has(message.thread_id)).slice(0, SEARCH_LIMIT)));
  if (found.length === 0) return { found, names: new Map() };
  return { found, names: namesOf(scope) };
}

const namesOf = (scope: ReadonlyMap<string, GatewayThread>): Map<string, string | null> =>
  new Map([...scope.values()].map((thread) => [thread.id, thread.name] as const));

/**
 * Trả lời một câu hỏi (offset đã được xác nhận trước khi vào đây). Trễ hơn 10 phút ⇒ xin hỏi lại; chưa bật ⇒ báo chưa bật;
 * Claude lỗi ở lần nào cũng ⇒ lời xin lỗi (ask_fail); không tìm thấy tin ⇒ không gọi Claude lần 2.
 * Gateway lỗi ⇒ báo chủ hộp thư rồi ném lỗi để lượt chạy báo down. Không ghi câu hỏi hay tin vào log.
 */
async function answerQuestion(ctx: Context, question: Question, counts: Counts): Promise<void> {
  if (isStale(question.date, ctx.now())) return say(ctx, ctx.texts.stale);
  if (ctx.ask === null) return say(ctx, ctx.texts.notConfigured);
  await say(ctx, ctx.texts.searching);
  const apologise = async (): Promise<void> => {
    counts.askFail += 1;
    await say(ctx, ctx.texts.failed);
  };
  const planText = await askClaude(ctx, buildPlanPrompt(question.text, ctx.now(), ctx.owner));
  if (planText === null) return apologise();
  const plan = parsePlan(planText, question.text);
  let searched: Awaited<ReturnType<typeof searchMessages>>;
  try {
    searched = await searchMessages(ctx, plan);
  } catch (error) {
    await say(ctx, ctx.texts.failed).catch(() => undefined);
    throw error;
  }
  if (searched.found.length === 0) {
    await say(ctx, ctx.texts.noMatch);
    counts.answered += 1;
    return;
  }
  const answer = cleanAnswer(await askClaude(ctx, buildAnswerPrompt(question.text, searched.found, searched.names, ctx.ownerUid, ctx.now(), ctx.owner)));
  if (answer === null) return apologise();
  await say(ctx, answer);
  counts.answered += 1;
}

/**
 * `/viec`: Claude đọc câu (kèm hôm nay theo VN) ⇒ việc hoặc hẹn; Claude lỗi / JSON hỏng / không có Claude ⇒ lưu thô bằng chính câu của chủ hộp thư
 * (đếm ask_fail khi có Claude mà không dùng được). Lưu qua POST /v1/tasks (manual, fingerprint theo update_id), rồi trả lời:
 * việc ⇒ "Đã thêm: …" + nút Xong/Mai; hẹn ⇒ đề xuất lịch + nút Tạo lịch/Bỏ. Lệnh lặp (created=false) trả lời y như lần đầu với id cũ.
 * Trễ hơn 10 phút ⇒ xin gõ lại, không lưu. Gateway lỗi ⇒ báo chủ hộp thư rồi ném lỗi (Kuma down).
 */
async function answerAddTask(ctx: Context, command: Extract<Command, { kind: "add_task" }>, counts: Counts): Promise<void> {
  if (isStale(command.date, ctx.now())) return say(ctx, ctx.texts.staleCommand);
  let parsed: AddTask | null = null;
  if (ctx.ask !== null) {
    parsed = parseAddTask(await askClaude(ctx, buildAddTaskPrompt(command.text, ctx.now(), ctx.owner)), ctx.now());
    if (parsed === null) counts.askFail += 1;
  }
  const task = parsed ?? rawAddTask(command.text);
  let created: Awaited<ReturnType<GatewayClient["createTasks"]>>[number] | undefined;
  try {
    [created] = await ctx.gateway.createTasks([buildNewTask(task, command.updateId)]);
    if (created === undefined) throw new GatewayError("Gateway POST /v1/tasks returned an unexpected shape");
  } catch (error) {
    await say(ctx, ctx.texts.addFailed).catch(() => undefined);
    throw error;
  }
  if (created.created) counts.tasksAdded += 1;
  if (task.kind === "event" && task.start !== null && task.end !== null) {
    await say(ctx, formatManualEventProposal({ text: task.text, start: task.start, end: task.end }), buildEventKeyboard(created.id));
  } else {
    await say(ctx, formatTaskAdded(task), buildTaskKeyboard(created.id));
  }
}

/** Tin 60 ngày của một người (chat riêng + tin họ gửi ở mọi cuộc chat trong phạm vi), tên cuộc chat và việc còn mở ở chat riêng. */
async function gatherPerson(ctx: Context, uid: string): Promise<{ found: ReturnType<typeof mergeFound>; names: Map<string, string | null>; tasks: GatewayTask[] }> {
  const since = new Date(ctx.now().getTime() - PERSON_WINDOW_MS).toISOString();
  let direct: GatewayMessage[] = [];
  try {
    direct = await ctx.gateway.listThreadMessages(uid, since);
  } catch (error) {
    // Không có chat riêng với người này trong phạm vi key: bỏ qua, vẫn còn tin họ gửi ở nơi khác.
    if (!(error instanceof GatewayError && error.status === 404)) throw error;
  }
  const sent = await ctx.gateway.listMessagesBySender(uid, since);
  if (direct.length === 0 && sent.length === 0) return { found: [], names: new Map(), tasks: [] };
  // Key `--all`: tin người này gửi ở group không nhãn cũng về ⇒ tự lọc: chỉ chat riêng và group mang nhãn của bot.
  const scope = await loadScopedThreads(ctx.gateway, ctx.scopeTags);
  const inScope = (message: GatewayMessage): boolean => scope.has(message.thread_id);
  const found = mergeFound([direct.filter(inScope), sent.filter(inScope)], PERSON_MAX_MESSAGES);
  if (found.length === 0) return { found, names: new Map(), tasks: [] };
  const names = namesOf(scope);
  let tasks: GatewayTask[] = [];
  try {
    tasks = [...(await ctx.gateway.listTasks({ status: "open" })), ...(await ctx.gateway.listTasks({ status: "snoozed" }))];
  } catch (error) {
    // Key không có quyền `tasks` (403): hồ sơ vẫn làm được, chỉ thiếu mục việc treo.
    if (!(error instanceof GatewayError && error.status === 403)) throw error;
  }
  return { found, names, tasks };
}

/**
 * `/nguoi`: /v1/people ⇒ chọn người (pickPerson); không ai ⇒ báo; chưa phân định ⇒ liệt kê tối đa 5, không gọi Claude.
 * Một người ⇒ gom tin, không có tin ⇒ báo, không gọi Claude; có ⇒ Claude viết hồ sơ ⇒ gửi (cắt cứng 3.500 ký tự).
 * Claude lỗi ⇒ lời xin lỗi (ask_fail). Gateway lỗi ⇒ báo chủ hộp thư rồi ném lỗi.
 */
async function answerPerson(ctx: Context, command: Extract<Command, { kind: "person" }>, counts: Counts): Promise<void> {
  if (isStale(command.date, ctx.now())) return say(ctx, ctx.texts.staleCommand);
  if (ctx.ask === null) return say(ctx, ctx.texts.notConfigured);
  let gathered: Awaited<ReturnType<typeof gatherPerson>>;
  let person;
  try {
    const people = await ctx.gateway.listPeople(stripHonorific(command.name));
    // Nhiều người khớp: cần giờ tin cuối của chat riêng (thread id = uid) để chọn người nói chuyện gần nhất.
    const lastChatAt = new Map<string, number>();
    if (people.length > 1) {
      for (const thread of await ctx.gateway.listThreads(undefined, "user")) {
        const at = thread.last_message_at ? Date.parse(thread.last_message_at) : Number.NaN;
        if (Number.isFinite(at)) lastChatAt.set(thread.id, at);
      }
    }
    const picked = pickPerson(people, command.name, lastChatAt, ctx.now());
    if (picked.type === "none") return await say(ctx, ctx.texts.noPerson);
    if (picked.type === "many") return await say(ctx, formatPersonList(picked.people, people.length >= PEOPLE_PAGE, ctx.owner, ctx.texts));
    person = picked.person;
    await say(ctx, ctx.texts.gatheringPerson);
    gathered = await gatherPerson(ctx, person.uid);
  } catch (error) {
    await say(ctx, ctx.texts.failed).catch(() => undefined);
    throw error;
  }
  if (gathered.found.length === 0) return say(ctx, ctx.texts.noPersonMessages);
  const profile = cleanAnswer(await askClaude(ctx, buildPersonPrompt(person, gathered.found, gathered.names, ctx.ownerUid, buildPersonTaskLines(gathered.tasks, person.uid), ctx.now(), ctx.owner)));
  if (profile === null) {
    counts.askFail += 1;
    return say(ctx, ctx.texts.failed);
  }
  await say(ctx, profile);
  counts.profiles += 1;
}

/** Lỗi Telegram khi chưa có phản hồi HTTP (mất mạng, hết giờ). */
function isTransportError(error: unknown): error is TelegramError & { transport: "network" | "timeout" } {
  return error instanceof TelegramError && error.transport !== undefined;
}

function failureOf(error: unknown): { stage: string; name: string; detail: string } {
  return {
    stage: error instanceof TelegramError ? "telegram" : error instanceof CalendarError || error instanceof GoogleAuthError ? "calendar" : "gateway",
    name: error instanceof Error ? error.name : "Error",
    detail: error instanceof Error ? error.message : "unknown error",
  };
}

export async function runTelegramBot(deps: JobDeps): Promise<JobResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const startedAt = now().getTime();
  const kumaUrl = httpUrl.safeParse(deps.env.BOT_KUMA_PUSH_URL).success ? deps.env.BOT_KUMA_PUSH_URL : undefined;
  let stage = "env";
  const counts: Counts = { updates: 0, handled: 0, ignored: 0, invalid: 0, gone: 0, errors: 0, conflicts: 0, questions: 0, answered: 0, askFail: 0, tasksAdded: 0, profiles: 0, drafts: 0, draftEdits: 0 };
  let failure: { stage: string; name: string; detail: string } | null = null;
  // Có giá trị khi getUpdates lỗi mạng/hết giờ: lượt kết thúc êm (ok, không push Kuma).
  let transport: "network" | "timeout" | undefined;
  let events: EventSink | null = null;
  try {
    const env = parseEnv(deps.env);
    stage = "profile";
    const profile = deps.profile ?? loadProfile(deps.env);
    stage = "env";
    const gateway = createGatewayClient({ baseUrl: env.GATEWAY_URL, apiKey: env.BOT_GATEWAY_API_KEY, fetch: doFetch, timeoutMs: CALL_TIMEOUT_MS });
    const calendar: CalendarConfig | null = env.GOOGLE_WIF_PRIVATE_KEY && env.GOOGLE_WIF_AUDIENCE && env.CALENDAR_SA_EMAIL && env.CALENDAR_ID
      ? { privateKey: env.GOOGLE_WIF_PRIVATE_KEY, audience: env.GOOGLE_WIF_AUDIENCE, serviceAccountEmail: env.CALENDAR_SA_EMAIL, calendarId: env.CALENDAR_ID }
      : null;
    const oauthToken = env.CLAUDE_CODE_OAUTH_TOKEN;
    const ask = deps.ask ?? (oauthToken ? (prompt: string) => runClaude(prompt, { oauthToken, timeoutMs: CLAUDE_TIMEOUT_MS }) : null);
    events = createEventSink(gateway, "telegram-bot");
    const ctx: Context = {
      env, ownerId: Number(env.DIGEST_TELEGRAM_CHAT_ID), gateway, doFetch, now, calendar, calendarToken: {}, ask, ownerUid: env.OWNER_UID,
      owner: profile.owner, scopeTags: profile.scope_tags, replyStyle: profile.reply_style, texts: botTexts(profile.owner), answers: buttonAnswers(profile.owner), events,
    };

    stage = "telegram";
    // offset = update đã xử lý cuối + 1; `pending` = có update đã xử lý mà Telegram chưa được xác nhận.
    let offset: number | undefined;
    let pending = false;
    // Lệnh tốn Claude đầu tiên của lượt (câu hỏi, /viec, /nguoi): dừng nhận update mới ngay sau nó.
    let asking: Command | null = null;
    for (;;) {
      const elapsed = now().getTime() - startedAt;
      const timeoutSec = Math.min(POLL_MAX_SEC, Math.floor((BUDGET_MS - elapsed) / 1000));
      if (timeoutSec < 1) break;
      let updates: TelegramUpdate[];
      try {
        updates = await getUpdates({
          botToken: env.TELEGRAM_BOT_TOKEN,
          ...(offset === undefined ? {} : { offset }),
          timeoutSec,
          allowedUpdates: ["callback_query", "message"],
          fetch: doFetch,
        });
      } catch (error) {
        // 409: một lượt khác (chạy chồng) đang giữ getUpdates. Lượt đó xử lý nút; lượt này dừng, không tính lỗi.
        if (error instanceof TelegramError && error.status === 409) {
          counts.conflicts += 1;
          break;
        }
        // Mất mạng hoặc hết giờ (chưa có phản hồi HTTP): kết thúc lượt êm. Offset chưa xác nhận nên lượt sau nhận lại đủ lệnh.
        if (isTransportError(error)) {
          transport = error.transport;
          break;
        }
        throw error;
      }
      pending = false;
      let stopped = false;
      for (const update of updates) {
        if (now().getTime() - startedAt >= HARD_STOP_MS) {
          stopped = true;
          break;
        }
        counts.updates += 1;
        let outcome: Outcome | "error" = "ignored";
        if (update.kind === "callback_query") {
          const pick = pickOf(ctx, update.callback);
          if (pick !== null && update.callback !== null) {
            // Chọn cuộc chat ⇒ soạn nháp (tốn Claude): như một lệnh, offset chỉ tới đây.
            offset = update.updateId + 1;
            pending = true;
            asking = { kind: "reply_pick", callback: update.callback, threadId: pick };
            break;
          }
          try {
            outcome = await handleCallback(ctx, update.callback);
          } catch (error) {
            // Lỗi gateway/Telegram ở một nút không được kẹt cả hàng đợi: ghi nhận, đi tiếp, cuối lượt báo down.
            outcome = "error";
            failure ??= failureOf(error);
          }
        } else if (update.kind === "message") {
          const intent = classifyMessage(update.message, ctx.ownerId, fallbackReason(ctx.owner));
          if (isClaudeIntent(intent)) {
            // Offset chỉ tới lệnh này: update sau nó (nếu có) để lượt sau.
            offset = update.updateId + 1;
            pending = true;
            asking = intent.type === "question"
              ? { kind: "question", question: { text: intent.text, date: intent.date } }
              : intent.type === "add_task"
                ? { kind: "add_task", text: intent.text, date: intent.date, updateId: update.updateId }
                : intent.type === "person"
                  ? { kind: "person", name: intent.name, date: intent.date }
                  : { kind: "reply", name: intent.name, intent: intent.intent, date: intent.date };
            break;
          }
          if (intent.type === "edit_draft") {
            try {
              outcome = await handleDraftEdit(ctx, intent);
              if (outcome === "handled") counts.draftEdits += 1;
            } catch (error) {
              outcome = "error";
              failure ??= failureOf(error);
            }
          } else if (intent.type !== "ignore") {
            try {
              await say(ctx, intent.type === "help" ? ctx.texts.help : intent.type === "usage" ? usageOf(ctx.texts)[intent.command] : ctx.texts.unknownCommand);
              outcome = "handled";
            } catch (error) {
              outcome = "error";
              failure ??= failureOf(error);
            }
          }
        }
        counts[outcome === "error" ? "errors" : outcome] += 1;
        offset = update.updateId + 1;
        pending = true;
      }
      if (stopped || asking !== null) break;
    }
    if (transport !== undefined) {
      // Không xử lý tiếp: không có gì để xác nhận hay trả lời khi mạng đang hỏng.
    } else if (asking !== null && offset !== undefined) {
      // Xác nhận offset TRƯỚC khi gọi Claude: lệnh chạy lâu, lượt kế tiếp phải không nhận lại nó.
      // 409 ⇒ lượt khác đang giữ getUpdates và sẽ nhận lệnh này; lượt này không làm gì (không trả lời hai lần).
      let confirmed = true;
      try {
        await getUpdates({ botToken: env.TELEGRAM_BOT_TOKEN, offset, timeoutSec: 0, allowedUpdates: ["callback_query", "message"], fetch: doFetch, timeoutMs: CALL_TIMEOUT_MS });
      } catch (error) {
        if (error instanceof TelegramError && error.status === 409) {
          counts.conflicts += 1;
          confirmed = false;
        } else if (isTransportError(error)) {
          // Chưa xác nhận được offset ⇒ lệnh chưa được nhận; không làm gì (không trả lời hai lần), lượt sau nhận lại.
          transport = error.transport;
          confirmed = false;
        } else {
          throw error;
        }
      }
      pending = false;
      if (confirmed) {
        if (asking.kind === "question") counts.questions += 1;
        try {
          if (asking.kind === "question") await answerQuestion(ctx, asking.question, counts);
          else if (asking.kind === "add_task") await answerAddTask(ctx, asking, counts);
          else if (asking.kind === "person") await answerPerson(ctx, asking, counts);
          else if (asking.kind === "reply") {
            if (isStale(asking.date, ctx.now())) await say(ctx, ctx.texts.staleCommand);
            else await answerReply(ctx, asking.name, asking.intent, counts);
          } else await answerPick(ctx, asking.callback, asking.threadId, counts);
          counts.handled += 1;
        } catch (error) {
          counts.errors += 1;
          failure ??= failureOf(error);
        }
      }
    } else if (offset !== undefined && pending && counts.conflicts === 0) {
      // Xác nhận update của lượt poll cuối (lượt poll sau mới xác nhận lượt trước). timeout 0: trả ngay.
      try {
        await getUpdates({ botToken: env.TELEGRAM_BOT_TOKEN, offset, timeoutSec: 0, allowedUpdates: ["callback_query", "message"], fetch: doFetch, timeoutMs: CALL_TIMEOUT_MS });
      } catch (error) {
        // Như ở vòng poll: 409 nghĩa là lượt kế tiếp đã bắt đầu; nó sẽ nhận lại (và xử lý lại an toàn) phần chưa xác nhận.
        // Lỗi mạng/hết giờ cũng vậy: update chưa xác nhận sẽ được giao lại.
        if (error instanceof TelegramError && error.status === 409) counts.conflicts += 1;
        else if (isTransportError(error)) transport = error.transport;
        else throw error;
      }
    }
  } catch (error) {
    failure = { stage, name: error instanceof Error ? error.name : "Error", detail: error instanceof Error ? error.message : "unknown error" };
  }

  if (failure === null && transport !== undefined) {
    // Lượt êm: không push Kuma (lượt sau sẽ push; mạng hỏng kéo dài thì Kuma tự báo vì quá hạn không có push).
    logger.warn("telegram-bot getUpdates unreachable, run ends quietly", { reason: transport, ...counts });
    return { ok: true, ...counts };
  }
  if (failure) logger.error("telegram-bot failed", { stage: failure.stage, error: failure.name, detail: failure.detail, ...counts });
  else if (counts.updates > 0) logger.info("telegram-bot done", counts);
  const summary = `updates=${counts.updates} handled=${counts.handled} ignored=${counts.ignored} invalid=${counts.invalid} gone=${counts.gone} err=${counts.errors} conflict=${counts.conflicts} questions=${counts.questions} answered=${counts.answered} ask_fail=${counts.askFail} tasks_added=${counts.tasksAdded} profiles=${counts.profiles} drafts=${counts.drafts} draft_edits=${counts.draftEdits} ${events?.summary() ?? NO_EVENTS}`;
  await pushKuma(doFetch, kumaUrl, failure ? "down" : "up", failure ? `failed at ${failure.stage}: ${failure.name} (${summary})` : summary);
  return { ok: failure === null, ...counts, ...(failure ? { stage: failure.stage } : {}) };
}

export async function main(deps: JobDeps = { env: process.env }): Promise<number> {
  const result = await runTelegramBot(deps);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
