// Job báo gấp qua Telegram: mỗi 15 phút xét đúng một ô 15 phút (group mang nhãn `scope_tags` của profile + MỌI chat riêng), gửi MỘT tin Telegram
// riêng cho chủ hộp thư nếu có tin cần xem ngay; không có thì không gửi. Coolify Scheduled Task:
// `node dist-consumers/consumers/telegram-alert/main.js` lúc `*/15 * * * *` UTC; chỉ báo cho ô bắt đầu trong giờ báo của profile (mặc định 07:00–22:59 VN), ngoài giờ chỉ push Kuma.
// Thêm: yêu cầu báo giá (thread nhãn `quote.tag` của profile, chữ khớp QUOTE_RE, Claude xác nhận) ⇒ tạo việc "Báo giá cho …" qua POST /v1/tasks
// và gửi MỘT tin brief riêng kèm nút Xong/Mai, chỉ khi việc mới tạo (created=true). Chạy SAU tin báo gấp của ô.
// ALERT_GATEWAY_API_KEY phải có quyền `tasks` (key tạo bằng --tasks); thiếu quyền ⇒ createTasks 403 ⇒ job báo down (Kuma), tin báo gấp vẫn đã gửi.
// Lý do 4 (15/12/2026): tin group tag tên chủ hộp thư nằm trong ô chờ 3 giờ mà chủ hộp thư chưa nhắn gì sau đó ⇒ nhắc đúng một lần (dùng lại dữ liệu đã tải).
// Lý do 5, 6 (spec 2026-12-27): chat riêng có cuộc gọi nhỡ hay tin thoại trong ô mà chưa trả lời ⇒ báo ngay, sự kiện `alert.waiting`; không soạn nháp.
// Nháp trả lời (spec 2026-12-17 §5.2): sau tin báo và báo giá, mỗi thread có lý do "chờ anh trả lời" (WAITING_REASON) hoặc
// "tag tên … chưa trả lời" (MENTION_WAITING_REASON) được soạn một nháp (Claude, giọng chủ hộp thư) rồi gửi một tin nháp riêng kèm nút Chép/Gửi/Bỏ.
// Tối đa DRAFT_MAX_PER_RUN lần soạn mỗi lượt; bỏ qua thread đã có nháp `draft` tạo trong 6 giờ. Claude lỗi ⇒ không nháp, job vẫn ok.
// Key cần quyền `outbox` (--outbox). Không gửi gì lên Zalo: nháp chỉ nằm ở bảng outbox của gateway.
// Hẹn vừa chốt (spec 2027-01-02-hen-trong-ngay): tin kèm nút Tạo lịch/Bỏ, sự kiện `alert.appointment`; tắt bằng ALERT_EVENTS_OFF=1.
// Sự kiện (spec 2026-12-17 §3): sau mỗi tin Telegram đã gửi, phát alert.urgent / alert.mention / alert.waiting (mỗi thread, mỗi loại),
// alert.quote (brief báo giá), reply.draft (tin nháp). Lỗi phát không làm hỏng job: Kuma đếm event_ok / event_fail / event_off.
// Chủ hộp thư, nhãn group, cấu hình báo giá, giọng nháp: profile (JOBS_PROFILE, consumers/lib/profile.ts); sai ⇒ job dừng ở stage profile.
// Không lưu trạng thái. Log chỉ số đếm: không nội dung tin, không tên người/thread, không secret, không raw.
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { logger } from "../../src/logger.js";
import { buildTaskKeyboard } from "../lib/callbackData.js";
import { runClaude, runClaudeWithAttachments, type Attachment } from "../lib/claude.js";
import { claudeEnv, claudeToken, requireClaude } from "../lib/claudeEnv.js";
import { draftSummary, fallbackReason, postDraft, threadLabel } from "../lib/draftMessage.js";
import { createEventSink, type EventSink } from "../lib/events.js";
import { loadProfile, type AlertProfile, type Profile } from "../lib/profile.js";
import { createGatewayClient, latestMessage, type FetchFn, type GatewayClient, type GatewayMessage, type GatewayTask, type GatewayThread } from "../lib/gateway.js";
import { parseAutoDraft, worthDrafting, type AutoDraft } from "../lib/draftGate.js";
import { askedBeforeAck } from "../lib/waiting.js";
import { buildReplyPrompt, loadReplyContext, type ReplyInput, type ReplyReason } from "../lib/reply.js";
import { activeDirectThreads, inJobScope, listDirectThreads, listTaggedThreads, loadDirectMessagesWithRaw } from "../lib/scope.js";
import { attachmentNote, loadMedia, MediaBudget, selectMedia, type LoadedMedia } from "../lib/mediaAttach.js";
import { sendTelegram } from "../lib/telegram.js";
import { isoDayVN, toVnIso } from "../lib/vnTime.js";
import { preferIpv4 } from "../lib/zaloMedia.js";
import { formatTimeVN, mergeThreads } from "../lib/format.js";
import {
  alertReasons,
  buildUrgencyPrompt,
  findContactHits,
  findKeywordCandidates,
  findMentionHits,
  formatAlert,
  findMentionWaitingHits,
  isWaitingForOwner,
  kindLabel,
  mergeAlertMessages,
  mergeHits,
  parseUrgency,
  pickContext,
  toAlertMessage,
  waitWindowOf,
  threadName,
  waitingCandidates,
  windowMessages,
  windowOf,
  CONTEXT_MS,
  type Alert,
  type AlertReasons,
  type Hit,
  type KeywordCandidate,
} from "./alert.js";
import { APPOINTMENT_MAX_PER_RUN, buildAppointmentPrompt, findAppointmentCandidates, mentionsClockTime, sameDayNote } from "./appointment.js";
import { buildEventKeyboard, formatEventProposal } from "../telegram-digest/digest.js";
import { isKnownEvent, isUpcoming, parseEvents, taskFingerprint } from "../telegram-digest/extract.js";
import { buildQuotePrompt, findQuoteCandidates, findQuoteFileCandidates, formatQuoteBrief, parseQuote, quoteFingerprint, quoteTaskText, type Quote, type QuoteCandidate } from "./quote.js";

const httpUrl = z.string().refine((value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
});

// Tên biến riêng (ALERT_*) vì app Coolify dùng chung env với sheet-daily và telegram-digest.
export const envSchema = z.object({
  GATEWAY_URL: httpUrl,
  ALERT_GATEWAY_API_KEY: z.string().regex(/^zg_\S+$/),
  ...claudeEnv,
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{20,}$/),
  DIGEST_TELEGRAM_CHAT_ID: z.string().regex(/^-?\d+$/),
  OWNER_UID: z.string().regex(/^\d+$/),
  /** Tên hiển thị Zalo của chủ hộp thư, cách nhau bằng dấu phẩy: nhận ra "@<tên>" trong tin khi không đọc được raw. */
  OWNER_MENTION_NAMES: z.string().transform((value) => value.split(",").map((name) => name.trim()).filter((name) => name.length >= 2)).pipe(z.array(z.string().max(60)).min(1)),
  ALERT_KUMA_PUSH_URL: httpUrl.optional(),
  /** "1" ⇒ không tự soạn nháp (nơi khác lo). Tin báo và sự kiện vẫn như thường. Không đặt hoặc "0" ⇒ tự soạn. */
  ALERT_DRAFTS_OFF: z.enum(["0", "1"]).optional(),
  /** "1" ⇒ không nhặt hẹn trong ngày (bản tin sáng vẫn nhặt). Không đặt hoặc "0" ⇒ nhặt. */
  ALERT_EVENTS_OFF: z.enum(["0", "1"]).optional(),
}).superRefine(requireClaude);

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

export type JobDeps = Readonly<{
  env: Record<string, string | undefined>;
  fetch?: FetchFn;
  /** Hỏi Claude; mặc định runClaude với token từ env. */
  summarize?: (prompt: string) => Promise<string | null>;
  /** Hỏi Claude kèm ảnh/PDF; mặc định runClaudeWithAttachments với token từ env. */
  summarizeWithFiles?: (prompt: string, attachments: readonly Attachment[]) => Promise<string | null>;
  /** Fetch để tải ảnh/PDF từ máy chủ Zalo; mặc định là `fetch` ở trên. */
  mediaFetch?: FetchFn;
  /** Chờ trước khi thử lại tải tệp (test đặt 0). */
  mediaRetryDelayMs?: number;
  now?: () => Date;
  /** Profile chủ hộp thư; mặc định đọc JOBS_PROFILE trong `env`. */
  profile?: Profile;
}>;

export type JobResult = Readonly<{
  ok: boolean;
  /** Số thread được báo. */
  alerts: number;
  /** Số tin trong ô. */
  messages: number;
  /** Số tin trong ô có `raw` (0 khi key không đọc được raw ⇒ lý do 1 không chạy). */
  rawMessages: number;
  claudeCalls: number;
  claudeFailures: number;
  sent: boolean;
  /** Số group có tin tag tên chủ hộp thư đã quá 3 giờ chưa được trả lời (lý do 4). */
  mentionWait: number;
  /** Số thread có tin khớp QUOTE_RE (nhãn báo giá, người gửi khác chủ hộp thư). */
  quoteCandidates: number;
  /** Số việc báo giá MỚI tạo (created=true; mỗi việc một tin brief). */
  quotes: number;
  /** Số lần Claude lỗi hoặc trả JSON hỏng khi xét báo giá. */
  quoteFail: number;
  /** Ảnh/PDF đã kèm cho Claude khi xét báo giá. */
  mediaOk: number;
  /** Ảnh/PDF đọc được nhưng bị bỏ (quá cỡ, quá trần, tải hỏng, loại lạ). */
  mediaSkip: number;
  /** Nháp trả lời đã tạo và gửi lên Telegram. */
  drafts: number;
  /** Thread bỏ qua vì đã có nháp `draft` tạo trong 6 giờ. */
  draftSkip: number;
  /** Lần soạn nháp mà Claude lỗi hoặc ra rỗng (không tạo nháp). */
  draftFail: number;
  /** Hẹn mới đã báo kèm nút Tạo lịch. */
  appointments: number;
  /** Lần Claude lỗi hoặc trả JSON hỏng khi xét hẹn (bản tin sáng nhặt lại). */
  appointmentFail: number;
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

/** Giờ VN của mốc đầu ô nằm trong `[from_hour, to_hour)` của profile. */
export function isActiveWindow(startMs: number, { from_hour: from, to_hour: to }: Pick<AlertProfile, "from_hour" | "to_hour">): boolean {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", hourCycle: "h23" }).format(new Date(startMs)));
  return hour >= from && hour < to;
}

/** Trần số lần soạn nháp (gọi Claude) mỗi lượt. */
export const DRAFT_MAX_PER_RUN = 5;
/** Thread đã có nháp `draft` tạo trong khoảng này thì không soạn thêm. */
export const DRAFT_RECENT_MS = 6 * 60 * 60 * 1000;
/** Mỗi thread chỉ cần biết có nháp mới hay không: một trang nhỏ là đủ (mới nhất trước). */
const DRAFT_LOOKUP_LIMIT = 20;

/** Lý do báo gấp ⇒ loại nháp. Thread có cả hai: chờ trả lời (chat riêng) được ưu tiên. Không có ⇒ null (không soạn nháp). */
export function draftReasonOf(alert: Pick<Alert, "reasons">, reasons: AlertReasons): { kind: ReplyReason; text: string } | null {
  if (alert.reasons.includes(reasons.waiting)) return { kind: "waiting", text: reasons.waiting };
  if (alert.reasons.includes(reasons.mentionWaiting)) return { kind: "mention", text: reasons.mentionWaiting };
  return null;
}

/** Loại sự kiện của một lý do báo gấp: tag tên (lý do 1, 4) ⇒ alert.mention; chờ trả lời ⇒ alert.waiting; còn lại (từ khoá gấp) ⇒ alert.urgent. */
export type AlertEventType = "alert.urgent" | "alert.mention" | "alert.waiting";
export function alertEventType(reason: string, reasons: AlertReasons): AlertEventType {
  if (reason === reasons.mention || reason === reasons.mentionWaiting) return "alert.mention";
  if (reason === reasons.waiting) return "alert.waiting";
  return "alert.urgent";
}

/** Tin gây ra một lý do: để gắn `msg_ids` và `dedupe_key` của sự kiện. */
type HitSource = Readonly<{ threadId: string; type: AlertEventType; msgId: string; at: number; /** Câu lý do gọi nhỡ hay tin thoại. */ contactReason?: string }>;

/** Mỗi thread được báo, mỗi loại một sự kiện: tin sớm nhất của loại đó, `summary` là dòng đầu + dòng của thread trong tin đã gửi. */
async function emitAlertEvents(
  events: EventSink,
  alerts: readonly Alert[],
  sources: readonly HitSource[],
  window: ReturnType<typeof windowOf>,
  profile: Profile,
): Promise<void> {
  const reasons = alertReasons(profile.owner, profile.alert.wait_hours);
  for (const alert of alerts) {
    const contact = sources.find((item) => item.threadId === alert.thread.id && item.contactReason !== undefined && alert.reasons.includes(item.contactReason));
    const isContact = (reason: string): boolean => sources.some((item) => item.threadId === alert.thread.id && item.contactReason === reason);
    // Claude có thể viết lý do trùng chữ với "gọi nhỡ": loại lấy thêm từ tin nguồn, để không mất sự kiện báo gấp.
    const types = [...new Set([...alert.reasons.map((reason) => isContact(reason) ? "alert.waiting" as const : alertEventType(reason, reasons)),
      ...sources.filter((item) => item.threadId === alert.thread.id).map((item) => item.type)])];
    for (const type of types) {
      const source = sources
        .filter((item) => item.threadId === alert.thread.id && item.type === type)
        .sort((a, b) => a.at - b.at)[0];
      await events.emit({
        type,
        severity: type === "alert.urgent" ? "urgent" : "warn",
        title: `${threadName(alert.thread)} (${kindLabel(alert.thread)})`,
        summary: formatAlert([alert], window, profile.owner) ?? "",
        thread_id: alert.thread.id,
        ...(source ? { msg_ids: [source.msgId] } : {}),
        // Báo ngay và nhắc sau 3 giờ có thể cùng một tin: hai sự kiện, không được coi là trùng.
        dedupe_key: `${type}:${alert.thread.id}:${source?.msgId ?? `w${window.start}`}${type === "alert.waiting" && contact ? ":now" : ""}`,
      });
    }
  }
}

/** Thread đã có nháp `draft` tạo trong 6 giờ qua (theo created_at). */
export async function hasRecentDraft(gateway: Pick<GatewayClient, "listDrafts">, threadId: string, now: Date): Promise<boolean> {
  const drafts = await gateway.listDrafts({ status: "draft", thread_id: threadId, limit: DRAFT_LOOKUP_LIMIT });
  return drafts.some((draft) => draft.thread_id === threadId && draft.status === "draft" && now.getTime() - Date.parse(draft.created_at) < DRAFT_RECENT_MS);
}

export async function runTelegramAlert(deps: JobDeps): Promise<JobResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  // Đọc riêng ALERT_KUMA_PUSH_URL để env sai ở chỗ khác vẫn báo down được.
  const kumaUrl = httpUrl.safeParse(deps.env.ALERT_KUMA_PUSH_URL).success ? deps.env.ALERT_KUMA_PUSH_URL : undefined;
  let stage = "env";
  let alertCount = 0;
  let messageCount = 0;
  let rawMessages = 0;
  let claudeCalls = 0;
  let claudeFailures = 0;
  let sent = false;
  let mentionWaitCount = 0;
  let quoteCandidateCount = 0;
  let quoteCount = 0;
  let quoteFail = 0;
  let mediaOk = 0;
  let mediaSkip = 0;
  let mediaFallback = 0;
  let draftCount = 0;
  let draftSkip = 0;
  let draftFail = 0;
  let appointmentCount = 0;
  let appointmentFail = 0;
  const counts = () => ({ drafts: draftCount, draftSkip, draftFail, appointments: appointmentCount, appointmentFail });
  try {
    const env = parseEnv(deps.env);
    stage = "profile";
    const profile = deps.profile ?? loadProfile(deps.env);
    const owner = profile.owner;
    const waitHours = profile.alert.wait_hours;
    const reasons = alertReasons(owner, waitHours);
    const noClaude = env.JOBS_NO_CLAUDE === "1";
    const scopeTags = profile.scope_tags;
    const summarize = deps.summarize ?? ((prompt: string) => runClaude(prompt, { oauthToken: claudeToken(env) }));
    const summarizeWithFiles = deps.summarizeWithFiles
      ?? ((prompt: string, attachments: readonly Attachment[]) => runClaudeWithAttachments(prompt, attachments, { oauthToken: claudeToken(env) }));
    const mediaBudget = new MediaBudget();
    const window = windowOf(now);
    // Chạy cả đêm để Kuma (interval ngắn) bắt được job hỏng, nhưng chỉ báo cho ô bắt đầu trong giờ báo của profile.
    if (!isActiveWindow(window.start, profile.alert)) {
      await pushKuma(doFetch, kumaUrl, "up", "quiet hours");
      return { ok: true, alerts: 0, messages: 0, rawMessages: 0, claudeCalls: 0, claudeFailures: 0, sent: false, mentionWait: 0, quoteCandidates: 0, quotes: 0, quoteFail: 0, mediaOk: 0, mediaSkip: 0, ...counts() };
    }

    stage = "gateway";
    const gateway = createGatewayClient({ baseUrl: env.GATEWAY_URL, apiKey: env.ALERT_GATEWAY_API_KEY, fetch: doFetch });
    const events = createEventSink(gateway, "telegram-alert");
    const threadLists: GatewayThread[][] = [];
    const messageLists = [];
    // Từ đầu ô chờ 3 giờ (sớm hơn đầu ô 15 phút): lý do 4 cần tin tag cũ và mọi tin chủ hộp thư sau nó. Các lý do khác vẫn lọc theo ô 15 phút.
    const since = new Date(waitWindowOf(window, waitHours).start).toISOString();
    for (const tag of scopeTags) {
      // Lọc lại theo nhãn ở client: key `--all` không tự giới hạn group.
      threadLists.push(await listTaggedThreads(gateway, tag));
      messageLists.push((await gateway.listMessagesWithRaw(tag, since)).map((message) => toAlertMessage(message, env.OWNER_UID, env.OWNER_MENTION_NAMES)));
    }
    // Đọc tới lúc chạy: chủ hộp thư đã trả lời sau cuối ô thì không báo gọi nhỡ nữa; tin mới của ô sau vẫn bị lọc theo ô.
    // Mọi chat riêng (spec 2026-12-17 §1). Tin: chỉ đọc chat riêng chưa nằm trong luồng theo nhãn VÀ có tin cuối từ đầu ô 15 phút
    // (lý do 1, 4 chỉ cho group; lý do 3 đọc tin cuối riêng), mỗi chat một lượt.
    const taggedIds = new Set(mergeThreads(threadLists).map((thread) => thread.id));
    const direct = await listDirectThreads(gateway);
    const freshDirect = activeDirectThreads(direct.filter((thread) => !taggedIds.has(thread.id)), window.start);
    const directReads = freshDirect.length;
    messageLists.push((await loadDirectMessagesWithRaw(gateway, freshDirect, new Date(window.start).toISOString(), new Date(Math.max(window.end, now.getTime())).toISOString()))
      .map((message) => toAlertMessage(message, env.OWNER_UID, env.OWNER_MENTION_NAMES)));
    const threads = mergeThreads([...threadLists, direct]).filter((thread) => inJobScope(thread, scopeTags));
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    // Tin của thread ngoài phạm vi (group không nhãn của job) bị bỏ ngay, không đi tiếp tới bước nào.
    const allMessages = mergeAlertMessages(messageLists).filter((message) => byId.has(message.thread_id));
    const inWindow = windowMessages(allMessages, byId, window);
    messageCount = inWindow.length;
    rawMessages = inWindow.filter((message) => message.hasRaw).length;

    const hits: Hit[] = findMentionHits(inWindow, byId, env.OWNER_UID, reasons);
    // Tin gây ra từng lý do (cho sự kiện). Lý do 1, 4: tin tag tên đúng giờ của hit.
    const hitSources: HitSource[] = [];
    const mentionSource = (list: readonly typeof allMessages[number][], hit: Hit): void => {
      const message = list.find((item) => item.thread_id === hit.thread.id && item.mentioned && item.sender_uid !== env.OWNER_UID && Date.parse(item.ts) === hit.at);
      if (message) hitSources.push({ threadId: hit.thread.id, type: "alert.mention", msgId: message.msg_id, at: hit.at });
    };
    for (const hit of hits) mentionSource(inWindow, hit);

    // Lý do 4: tag tên trong group, ô chờ 3 giờ, chủ hộp thư chưa nhắn gì sau đó. Dùng cùng dữ liệu đã tải, không gọi thêm gateway.
    const mentionWaiting = findMentionWaitingHits(allMessages, byId, env.OWNER_UID, window, reasons, waitHours);
    mentionWaitCount = mentionWaiting.length;
    hits.push(...mentionWaiting);
    for (const hit of mentionWaiting) mentionSource(allMessages, hit);

    // Lý do 5, 6: gọi nhỡ, tin thoại trong chat riêng. Dùng cùng dữ liệu đã tải.
    for (const { msgId, ...hit } of findContactHits(allMessages, byId, env.OWNER_UID, window)) {
      hits.push(hit);
      hitSources.push({ threadId: hit.thread.id, type: "alert.waiting", msgId, at: hit.at, contactReason: hit.reason });
    }

    // Lý do 3: tin cuối của chat riêng nằm trong ô chờ 3 giờ.
    for (const thread of waitingCandidates(threads, window, waitHours)) {
      const last: GatewayMessage | null = await latestMessage(gateway, thread);
      if (last && (isWaitingForOwner(last, env.OWNER_UID, window, waitHours) || await askedBeforeAck(gateway, last, env.OWNER_UID))) {
        hits.push({ thread, at: Date.parse(last.ts), reason: reasons.waiting });
        hitSources.push({ threadId: thread.id, type: "alert.waiting", msgId: last.msg_id, at: Date.parse(last.ts) });
      }
    }

    // Lý do 2: ngữ cảnh 2 giờ của mỗi thread có tin khớp từ khoá.
    const candidates = findKeywordCandidates(inWindow, byId, env.OWNER_UID);
    const contexts = new Map<string, GatewayMessage[]>();
    // Tin 2 giờ của mỗi thread đã tải: báo giá dùng lại, không gọi gateway lần nữa cho cùng thread.
    const threadMessages = new Map<string, GatewayMessage[]>();
    const contextSince = new Date(window.end - CONTEXT_MS).toISOString();
    for (const candidate of candidates) {
      const fetched = await gateway.listThreadMessages(candidate.thread.id, contextSince);
      threadMessages.set(candidate.thread.id, fetched);
      contexts.set(candidate.thread.id, pickContext(fetched, candidate, window));
    }
    // Profile không có `quote`, hoặc không có Claude để xác nhận ⇒ tắt xét báo giá.
    const quoteConfig = noClaude ? null : profile.quote;
    const keywordQuotes = quoteConfig === null ? [] : findQuoteCandidates(inWindow, byId, env.OWNER_UID, quoteConfig.tag, quoteConfig.keywords);
    // Thêm thread có file tên kiểu báo giá / hợp đồng / đề nghị thanh toán (spec 2026-12-17 §2).
    const quoteCandidates = quoteConfig === null ? [] : [...keywordQuotes, ...findQuoteFileCandidates(inWindow, byId, env.OWNER_UID, keywordQuotes, quoteConfig.tag)];
    quoteCandidateCount = quoteCandidates.length;
    logger.info("telegram-alert data loaded", { threads: threads.length, directReads, messages: messageCount, rawMessages, candidates: candidates.length, mentionWait: mentionWaitCount, quoteCandidates: quoteCandidateCount });

    stage = "claude";
    // Tuần tự: một lần gọi Claude mỗi thread có tin khớp.
    for (const candidate of candidates) {
      const at = Math.min(...candidate.matches.map((message) => Date.parse(message.ts)));
      // Không có Claude ⇒ báo với lý do cố định, không tính là Claude lỗi.
      const reason = noClaude ? undefined : await keywordReason(candidate, contexts.get(candidate.thread.id) ?? [], env.OWNER_UID, summarize, owner);
      if (!noClaude) claudeCalls += 1;
      if (!noClaude && reason === undefined) claudeFailures += 1;
      if (reason !== null) {
        hits.push({ thread: candidate.thread, at, reason: reason ?? reasons.keywordFallback });
        const first = candidate.matches.find((message) => Date.parse(message.ts) === at) ?? candidate.matches[0];
        if (first) hitSources.push({ threadId: candidate.thread.id, type: "alert.urgent", msgId: first.msg_id, at });
      }
    }

    const alerts = mergeHits(hits);
    alertCount = alerts.length;
    const text = formatAlert(alerts, window, owner);

    if (text !== null) {
      stage = "telegram";
      const parts = await sendTelegram({ botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.DIGEST_TELEGRAM_CHAT_ID, text, fetch: doFetch });
      sent = true;
      logger.info("telegram-alert sent", { parts, alerts: alertCount });
      await emitAlertEvents(events, alerts, hitSources, window, profile);
    }

    // Báo giá chạy sau tin báo gấp: createTasks/Telegram lỗi ở đây ném ra, job báo down nhưng tin báo gấp đã đi.
    for (const candidate of quoteCandidates) {
      if (quoteConfig === null) break;
      const quoteProfile = { owner, quote: quoteConfig };
      stage = "quote";
      const context = await contextFor(candidate);
      // Ảnh/PDF người khác gửi trong ô 15 phút của thread này. Tải hỏng ⇒ bỏ tệp; không còn tệp ⇒ đường cũ.
      const selection = selectMedia(inWindow.filter((message) => message.thread_id === candidate.thread.id), env.OWNER_UID);
      mediaSkip += selection.skipped;
      let files: LoadedMedia[] = [];
      if (selection.candidates.length > 0) {
        const loaded = await loadMedia(selection.candidates, { fetch: deps.mediaFetch ?? doFetch, budget: mediaBudget, ...(deps.mediaRetryDelayMs !== undefined ? { retryDelayMs: deps.mediaRetryDelayMs } : {}) });
        mediaOk += loaded.ok;
        mediaSkip += loaded.skipped;
        files = loaded.files;
      }
      let quote: Quote | null | undefined;
      if (files.length > 0) {
        const attachments = files.map((file) => file.attachment);
        quote = await quoteOf(candidate, context, env.OWNER_UID, now, (prompt) => summarizeWithFiles(prompt, attachments), quoteProfile, attachmentNote(files, formatTimeVN));
        // Lần kèm tệp hỏng ⇒ hỏi lại chỉ bằng chữ như cũ.
        if (quote === undefined) mediaFallback += 1;
      }
      if (quote === undefined) quote = await quoteOf(candidate, context, env.OWNER_UID, now, summarize, quoteProfile);
      if (quote === undefined) {
        quoteFail += 1;
        continue;
      }
      if (quote === null) continue;
      stage = "tasks";
      const [created] = await gateway.createTasks([{
        thread_id: candidate.thread.id,
        kind: "task",
        text: quoteTaskText(quote),
        fingerprint: quoteFingerprint(candidate.thread.id, isoDayVN(now)),
        due_date: isoDayVN(now),
      }]);
      if (created?.created !== true) continue;
      quoteCount += 1;
      stage = "telegram";
      const brief = formatQuoteBrief(quote, candidate.thread, quoteConfig.brief_note);
      await sendTelegram({
        botToken: env.TELEGRAM_BOT_TOKEN,
        chatId: env.DIGEST_TELEGRAM_CHAT_ID,
        text: brief,
        replyMarkup: buildTaskKeyboard(created.id),
        fetch: doFetch,
      });
      const firstMatch = candidate.matches[0]?.msg_id;
      await events.emit({
        type: "alert.quote",
        severity: "warn",
        title: `Khách hỏi giá · ${threadName(candidate.thread)}`,
        summary: brief,
        thread_id: candidate.thread.id,
        ...(firstMatch ? { msg_ids: [firstMatch] } : {}),
        data: { task_id: created.id },
        dedupe_key: `alert.quote:${candidate.thread.id}:${firstMatch ?? isoDayVN(now)}`,
      });
    }
    logger.info("telegram-alert quotes", { candidates: quoteCandidateCount, created: quoteCount, failed: quoteFail, mediaOk, mediaSkip, mediaFallback });

    // Hẹn vừa chốt: hỏi Claude, tạo việc `event`, gửi tin kèm nút Tạo lịch/Bỏ. Nơi nào đọc bot thì nơi đó xử lý nút.
    const appointmentsOff = noClaude || env.ALERT_EVENTS_OFF === "1";
    let asked = 0;
    let known: GatewayTask[] | null = null;
    for (const { thread, ackOnly } of appointmentsOff ? [] : findAppointmentCandidates(inWindow, byId)) {
      if (asked >= APPOINTMENT_MAX_PER_RUN) break;
      const recent = await recentOf(thread.id);
      if (ackOnly && !mentionsClockTime(recent)) continue;
      asked += 1;
      stage = "appointment";
      const found = parseEvents(await summarize(buildAppointmentPrompt(thread, recent, env.OWNER_UID, owner, now)).catch(() => null));
      if (found === null) {
        appointmentFail += 1;
        continue;
      }
      for (const event of found) {
        if (!isUpcoming(event, now)) continue;
        stage = "tasks";
        known ??= await gateway.listTasks({ kind: "event" });
        if (isKnownEvent(known, thread.id, event)) continue;
        const text = formatEventProposal(event, thread, sameDayNote(known, thread.id, event.start));
        const [created] = await gateway.createTasks([{
          thread_id: thread.id,
          kind: "event",
          text: event.title,
          fingerprint: taskFingerprint(thread.id, "event", event.title, event.start),
          event_start: toVnIso(event.start),
          event_end: toVnIso(event.end),
        }]);
        if (created?.created !== true) continue;
        stage = "telegram";
        await sendTelegram({ botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.DIGEST_TELEGRAM_CHAT_ID, text, replyMarkup: buildEventKeyboard(created.id), fetch: doFetch });
        appointmentCount += 1;
        await events.emit({
          type: "alert.appointment",
          severity: "info",
          title: `Hẹn mới · ${threadName(thread)}`,
          summary: text,
          thread_id: thread.id,
          data: { task_id: created.id, start: toVnIso(event.start), end: toVnIso(event.end) },
          dedupe_key: `alert.appointment:${created.id}`,
        });
      }
    }
    if (asked > 0) logger.info("telegram-alert appointments", { asked, created: appointmentCount, failed: appointmentFail });

    // Nháp trả lời: sau tin báo (và báo giá). Lỗi gateway/Telegram ở đây ném ra (job down) nhưng các tin trước đã đi.
    // ALERT_DRAFTS_OFF=1: trợ lý ngoài (đọc alert.waiting, alert.mention) lo phần trả lời, job chỉ báo.
    const draftsOff = noClaude || env.ALERT_DRAFTS_OFF === "1";
    let draftAttempts = 0;
    for (const alert of draftsOff ? [] : alerts) {
      const reason = draftReasonOf(alert, reasons);
      if (reason === null) continue;
      if (draftAttempts >= DRAFT_MAX_PER_RUN) break;
      stage = "draft";
      if (await hasRecentDraft(gateway, alert.thread.id, now)) {
        draftSkip += 1;
        continue;
      }
      const context = await loadReplyContext(gateway, alert.thread.id, env.OWNER_UID, now);
      if (!worthDrafting(context, env.OWNER_UID)) {
        draftSkip += 1;
        continue;
      }
      draftAttempts += 1;
      const answer = await autoDraft({ thread: alert.thread, context, ownerUid: env.OWNER_UID, reason: reason.kind, intent: null, owner, replyStyle: profile.reply_style, waitHours }, summarize);
      if (answer === null) {
        draftFail += 1;
        continue;
      }
      if (answer.kind === "none") {
        draftSkip += 1;
        continue;
      }
      const text = answer.text;
      stage = "telegram";
      const draft = await postDraft(gateway, { botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.DIGEST_TELEGRAM_CHAT_ID, fetch: doFetch }, alert.thread, text, reason.text, fallbackReason(owner));
      draftCount += 1;
      await events.emit({
        type: "reply.draft",
        severity: "info",
        title: `Nháp trả lời · ${threadLabel(draft.thread_name)}`,
        summary: draftSummary(draft, reason.text, fallbackReason(owner)),
        thread_id: alert.thread.id,
        draft_id: draft.id,
        data: { reason: reason.kind },
        dedupe_key: `draft:${draft.id}`,
      });
    }
    if (draftAttempts > 0 || draftSkip > 0) logger.info("telegram-alert drafts", { created: draftCount, skipped: draftSkip, failed: draftFail });

    await pushKuma(
      doFetch,
      kumaUrl,
      "up",
      `alerts=${alertCount} msgs=${messageCount} raw=${rawMessages} claude=${claudeCalls} claude_fail=${claudeFailures} quote=${quoteCandidateCount} quote_new=${quoteCount} quote_fail=${quoteFail} mention_wait=${mentionWaitCount} dm_reads=${directReads} media_ok=${mediaOk} media_skip=${mediaSkip} drafts=${draftCount} draft_skip=${draftSkip} draft_fail=${draftFail} appt=${appointmentCount} appt_fail=${appointmentFail} ${events.summary()}${draftsOff ? " auto_draft=off" : ""}`,
    );
    return { ok: true, alerts: alertCount, messages: messageCount, rawMessages, claudeCalls, claudeFailures, sent, mentionWait: mentionWaitCount, quoteCandidates: quoteCandidateCount, quotes: quoteCount, quoteFail, mediaOk, mediaSkip, ...counts() };

    /** Ngữ cảnh 2 giờ của thread: dùng lại danh sách đã tải ở lý do 2, chưa có thì tải một lần. */
    async function contextFor(candidate: QuoteCandidate): Promise<GatewayMessage[]> {
      const fetched = await recentOf(candidate.thread.id);
      stage = "quote";
      return pickContext(fetched, candidate, window);
    }

    /** Tin 2 giờ của thread, mỗi lượt tải một lần. Lỗi gateway ở đây được ghi là "gateway", không phải bước đang hỏi Claude. */
    async function recentOf(threadId: string): Promise<GatewayMessage[]> {
      const cached = threadMessages.get(threadId);
      if (cached !== undefined) return cached;
      stage = "gateway";
      const fetched = await gateway.listThreadMessages(threadId, contextSince);
      threadMessages.set(threadId, fetched);
      return fetched;
    }
  } catch (error) {
    // Thông báo lỗi của các lib không chứa nội dung tin hay secret; vẫn chỉ log tên + thông báo.
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : "unknown error";
    logger.error("telegram-alert failed", { stage, error: name, detail: message });
    await pushKuma(doFetch, kumaUrl, "down", `failed at ${stage}: ${name}`);
    return { ok: false, alerts: alertCount, messages: messageCount, rawMessages, claudeCalls, claudeFailures, sent, mentionWait: mentionWaitCount, quoteCandidates: quoteCandidateCount, quotes: quoteCount, quoteFail, mediaOk, mediaSkip, ...counts(), stage };
  }
}

/**
 * Hỏi Claude về một thread. Trả lý do (Claude viết), `null` = Claude nói KHÔNG, `undefined` = Claude lỗi hoặc trả thứ không đọc được
 * (người gọi báo với lý do cố định: thà báo thừa còn hơn sót).
 */
async function keywordReason(
  candidate: KeywordCandidate,
  context: readonly GatewayMessage[],
  ownerUid: string,
  summarize: (prompt: string) => Promise<string | null>,
  owner: Profile["owner"],
): Promise<string | null | undefined> {
  let result: string | null;
  try {
    result = await summarize(buildUrgencyPrompt(candidate, context, ownerUid, owner));
  } catch {
    return undefined;
  }
  const verdict = parseUrgency(result);
  if (verdict === null) return undefined;
  return verdict.alert ? verdict.reason : null;
}

/** Claude lỗi hay ném lỗi ⇒ null, không log gì. */
async function autoDraft(input: ReplyInput, ask: (prompt: string) => Promise<string | null>): Promise<AutoDraft> {
  try {
    return parseAutoDraft(await ask(buildReplyPrompt(input)));
  } catch {
    return null;
  }
}

/**
 * Hỏi Claude về một thread có tin khớp QUOTE_RE. Trả Quote khi đúng là khách hỏi giá, `null` = Claude nói không phải,
 * `undefined` = Claude lỗi hoặc JSON hỏng (không báo, người gọi đếm quoteFail).
 */
async function quoteOf(
  candidate: QuoteCandidate,
  context: readonly GatewayMessage[],
  ownerUid: string,
  now: Date,
  summarize: (prompt: string) => Promise<string | null>,
  profile: Parameters<typeof buildQuotePrompt>[5],
  fileNote: readonly string[] = [],
): Promise<Quote | null | undefined> {
  let result: string | null;
  try {
    result = await summarize(buildQuotePrompt(candidate, context, ownerUid, now, fileNote, profile));
  } catch {
    return undefined;
  }
  const verdict = parseQuote(result);
  if (verdict === null) return undefined;
  return verdict.quote ? verdict : null;
}

export async function main(deps: JobDeps = { env: process.env }): Promise<number> {
  preferIpv4();
  const result = await runTelegramAlert(deps);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
