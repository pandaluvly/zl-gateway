// Job Telegram sáng: đọc tin Zalo 24 giờ qua (các nhãn `digest_sections` của profile + mọi chat riêng) qua gateway, Claude rút việc mới / hẹn / việc cũ đã xong,
// lưu việc vào /v1/tasks (key có quyền `tasks`), gửi bản tin cho chủ hộp thư kèm mục "Việc còn tồn" và nút Xong/Mai,
// rồi mỗi hẹn mới một tin đề xuất lịch (nút Tạo lịch/Bỏ; nút do job telegram-bot xử lý).
// Coolify Scheduled Task: `node dist-consumers/consumers/telegram-digest/main.js` lúc 0 0 * * * UTC (07:00 VN).
// Gateway tasks lỗi thì bản tin vẫn gửi (không mục tồn, không nút). Log chỉ số đếm: không nội dung tin, không tên người/thread, không secret.
// Bản tin gửi xong ⇒ phát sự kiện `digest.morning` (dedupe theo ngày VN; lỗi phát không làm hỏng job, Kuma đếm event_ok/event_fail/event_off).
// DIGEST_TELEGRAM_OFF=1 ⇒ không gửi Telegram, chỉ phát sự kiện cho nơi khác dựng bản tin; khi đó phát lỗi là job hỏng (không ai nhận được gì).
// Các phần theo nhãn và tên chủ hộp thư lấy từ profile (JOBS_PROFILE); profile sai ⇒ job dừng ở stage profile.
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { logger } from "../../src/logger.js";
import { runClaude, runClaudeWithAttachments, type Attachment } from "../lib/claude.js";
import { claudeEnv, claudeToken, requireClaude } from "../lib/claudeEnv.js";
import { isTaskId } from "../lib/callbackData.js";
import { createGatewayClient, type FetchFn, type GatewayTask, type NewTask } from "../lib/gateway.js";
import { activeDirectThreads, listDirectThreads, listTaggedThreads, loadDirectMessages } from "../lib/scope.js";
import { attachmentNote, loadMedia, MediaBudget, selectMedia } from "../lib/mediaAttach.js";
import { createEventSink } from "../lib/events.js";
import { loadProfile, type Profile } from "../lib/profile.js";
import { sendTelegram } from "../lib/telegram.js";
import { isoDayVN, toVnIso } from "../lib/vnTime.js";
import { preferIpv4 } from "../lib/zaloMedia.js";
import { formatTimeVN } from "../lib/format.js";
import {
  autoDoneItem,
  buildBacklog,
  buildDigest,
  buildEventKeyboard,
  buildExtractionPrompt,
  buildKeyboard,
  buildSectionActivity,
  digestTexts,
  DIRECT_SECTION,
  eventPayloadOf,
  formatDateHeader,
  formatEventLine,
  formatEventProposal,
  isAwaitingReply,
  MAX_OPEN_IN_PROMPT,
  partitionDigest,
  WINDOW_MS,
  type AutoDoneItem,
  type EventProposal,
  type OpenTask,
  type SectionDigest,
  type TaskRef,
  type ThreadActivity,
  type ThreadDigest,
} from "./digest.js";
import { isKnownEvent, isUpcoming, parseExtraction, taskFingerprint, type ExtractedEvent, type Extraction } from "./extract.js";

/** Kết quả khi chạy không có Claude: không việc, không hẹn; khác với null (Claude lỗi). */
const NO_EXTRACTION: Extraction = { tasks: [], events: [], done: [] };

const httpUrl = z.string().refine((value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
});

// Tên biến riêng (DIGEST_*) vì app Coolify dùng chung env với sheet-daily.
export const envSchema = z.object({
  GATEWAY_URL: httpUrl,
  DIGEST_GATEWAY_API_KEY: z.string().regex(/^zg_\S+$/),
  ...claudeEnv,
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{20,}$/),
  DIGEST_TELEGRAM_CHAT_ID: z.string().regex(/^-?\d+$/),
  OWNER_UID: z.string().regex(/^\d+$/),
  DIGEST_KUMA_PUSH_URL: httpUrl.optional(),
  /** "1" ⇒ không gửi Telegram, chỉ phát `digest.morning`. Không đặt hoặc "0" ⇒ gửi như thường. */
  DIGEST_TELEGRAM_OFF: z.enum(["0", "1"]).optional(),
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
  /** Gọi Claude; mặc định runClaude với token từ env. */
  summarize?: (prompt: string) => Promise<string | null>;
  /** Gọi Claude kèm ảnh/PDF; mặc định runClaudeWithAttachments với token từ env. */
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
  threads: number;
  messages: number;
  summaryFailures: number;
  /** Việc mới lưu ở gateway lượt này. */
  tasksNew: number;
  /** Việc tự đánh dấu xong lượt này. */
  autoDone: number;
  /** Số việc trong mục "Việc còn tồn" (kể cả phần bị cắt "+N việc nữa"). */
  backlog: number;
  /** Số tin đề xuất lịch đã gửi. */
  events: number;
  /** Có bước nào của gateway tasks lỗi (liệt kê, tạo, đánh dấu xong). Bản tin vẫn được gửi. */
  tasksFailed: boolean;
  /** Ảnh/PDF đã kèm cho Claude lượt này. */
  mediaOk: number;
  /** Ảnh/PDF đọc được nhưng bị bỏ (quá cỡ, quá trần, tải hỏng, loại lạ). */
  mediaSkip: number;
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

type Pending = Readonly<{
  entry: ThreadActivity;
  /** Việc đang mở đã đưa cho Claude (≤ 20): chỉ id trong đây mới được `done`. */
  given: readonly OpenTask[];
  extraction: Extraction | null;
  upcoming: readonly ExtractedEvent[];
}>;

/** Chế độ chỉ phát sự kiện mà không phát được: không nơi nào nhận bản tin, phải báo down. */
export class EventNotEmittedError extends Error {
  constructor() {
    super("digest.morning was not emitted while Telegram is off");
    this.name = "EventNotEmittedError";
  }
}

/** Lỗi gateway tasks không chặn bản tin: chỉ log tên bước và thông báo của lib (không có key, nội dung tin). */
function warnTasks(step: string, error: unknown): void {
  logger.warn("telegram-digest tasks failed", {
    stage: "tasks",
    step,
    error: error instanceof Error ? error.name : "Error",
    detail: error instanceof Error ? error.message : "unknown error",
  });
}

export async function runTelegramDigest(deps: JobDeps): Promise<JobResult> {
  const doFetch = deps.fetch ?? fetch;
  const now = (deps.now ?? (() => new Date()))();
  // Đọc riêng DIGEST_KUMA_PUSH_URL để env sai ở chỗ khác vẫn báo down được.
  const kumaUrl = httpUrl.safeParse(deps.env.DIGEST_KUMA_PUSH_URL).success ? deps.env.DIGEST_KUMA_PUSH_URL : undefined;
  let stage = "env";
  let threads = 0;
  let messages = 0;
  let summaryFailures = 0;
  let tasksNew = 0;
  let autoDone = 0;
  let backlogCount = 0;
  let events = 0;
  let tasksFailed = false;
  let mediaOk = 0;
  let mediaSkip = 0;
  let mediaFallback = 0;
  const result = (ok: boolean): JobResult => ({
    ok, threads, messages, summaryFailures, tasksNew, autoDone, backlog: backlogCount, events, tasksFailed, mediaOk, mediaSkip, ...(ok ? {} : { stage }),
  });
  try {
    const env = parseEnv(deps.env);
    stage = "profile";
    const profile = deps.profile ?? loadProfile(deps.env);
    const owner = profile.owner;
    const telegramOff = env.DIGEST_TELEGRAM_OFF === "1";
    const noClaude = env.JOBS_NO_CLAUDE === "1";
    const texts = digestTexts(owner, profile.digest_sections);
    const summarize = deps.summarize ?? ((prompt: string) => runClaude(prompt, { oauthToken: claudeToken(env) }));
    const summarizeWithFiles = deps.summarizeWithFiles
      ?? ((prompt: string, attachments: readonly Attachment[]) => runClaudeWithAttachments(prompt, attachments, { oauthToken: claudeToken(env) }));
    const mediaBudget = new MediaBudget();

    stage = "gateway";
    const gateway = createGatewayClient({ baseUrl: env.GATEWAY_URL, apiKey: env.DIGEST_GATEWAY_API_KEY, fetch: doFetch });
    const sink = createEventSink(gateway, "telegram-digest");
    const since = new Date(now.getTime() - WINDOW_MS).toISOString();
    const seen = new Set<string>();
    const loaded = [];
    for (const section of profile.digest_sections) {
      if (section.tag === null) continue;
      const only = section.types.length === 1 ? section.types[0] : undefined;
      // Lọc lại theo nhãn ở client: key `--all` không tự giới hạn group.
      const listed = await listTaggedThreads(gateway, section.tag, only);
      const recent = await gateway.listMessages(section.tag, since);
      loaded.push({ section, activity: buildSectionActivity(section, listed, recent, seen, now) });
    }
    // Chat riêng còn lại (spec 2026-12-17 §1): chỉ chat có tin cuối trong 24 giờ, đọc tin từng chat một lượt.
    const direct = activeDirectThreads((await listDirectThreads(gateway)).filter((thread) => !seen.has(thread.id)), now.getTime() - WINDOW_MS);
    const directMessages = await loadDirectMessages(gateway, direct, since, now.toISOString());
    const directActivity = buildSectionActivity(DIRECT_SECTION, direct, directMessages, seen, now);
    // Phần này chỉ hiện khi có tin (bản tin không thêm dòng "Không có tin mới." thừa).
    if (directActivity.length > 0) loaded.push({ section: DIRECT_SECTION, activity: directActivity });
    const directReads = direct.length;
    threads = loaded.reduce((sum, { activity }) => sum + activity.length, 0);
    messages = loaded.reduce((sum, { activity }) => sum + activity.reduce((n, a) => n + a.messages.length, 0), 0);
    logger.info("telegram-digest data loaded", { threads, messages, directReads });

    // Việc đang theo dõi. Lỗi (vd key chưa có quyền `tasks`) ⇒ chạy tiếp theo cách cũ: không mục tồn, không nút, không ghi gì.
    let tasksOk = true;
    let existing: GatewayTask[] = [];
    try {
      existing = [...(await gateway.listTasks({ status: "open", kind: "task" })), ...(await gateway.listTasks({ status: "snoozed", kind: "task" }))];
    } catch (error) {
      tasksOk = false;
      tasksFailed = true;
      warnTasks("list", error);
    }
    const openByThread = new Map<string, OpenTask[]>();
    for (const task of existing) {
      // Việc manual (không có thread) chưa vào danh sách theo thread; hiển thị để đợt sau.
      if (task.status !== "open" || task.thread_id === null || !isTaskId(task.id)) continue;
      const list = openByThread.get(task.thread_id) ?? [];
      list.push({ id: task.id, text: task.text });
      openByThread.set(task.thread_id, list);
    }

    stage = "claude";
    const bySection: { title: string; pendings: Pending[] }[] = [];
    // Tuần tự: một lần gọi Claude mỗi thread có tin mới. JSON hỏng ⇒ coi như Claude lỗi, không ghi gì cho thread đó.
    for (const { section, activity } of loaded) {
      const pendings: Pending[] = [];
      for (const entry of activity) {
        const given = (openByThread.get(entry.thread.id) ?? []).slice(0, MAX_OPEN_IN_PROMPT);
        let extraction: Extraction | null = null;
        // Không có Claude: chỉ đếm tin và ai đang chờ, không gọi, không tính là lỗi.
        if (noClaude) {
          pendings.push({ entry, given, extraction: NO_EXTRACTION, upcoming: [] });
          continue;
        }
        try {
          // Ảnh/PDF người khác gửi trong 24 giờ (spec 2026-12-17 §2). Không có tệp ⇒ đường cũ y nguyên.
          const selection = selectMedia(entry.messages, env.OWNER_UID);
          mediaSkip += selection.skipped;
          const loadedMedia = selection.candidates.length > 0
            ? await loadMedia(selection.candidates, { fetch: deps.mediaFetch ?? doFetch, budget: mediaBudget, ...(deps.mediaRetryDelayMs !== undefined ? { retryDelayMs: deps.mediaRetryDelayMs } : {}) })
            : null;
          mediaOk += loadedMedia?.ok ?? 0;
          mediaSkip += loadedMedia?.skipped ?? 0;
          let raw: string | null = null;
          if (loadedMedia && loadedMedia.files.length > 0) {
            const prompt = buildExtractionPrompt(entry, env.OWNER_UID, given, now, attachmentNote(loadedMedia.files, formatTimeVN), owner);
            raw = await summarizeWithFiles(prompt, loadedMedia.files.map((file) => file.attachment));
            extraction = parseExtraction(raw);
            // Lần kèm tệp hỏng (PDF quá nhiều trang, API từ chối…) ⇒ hỏi lại chỉ bằng chữ như cũ, để chat không mất việc.
            if (extraction === null) mediaFallback += 1;
          }
          if (extraction === null) extraction = parseExtraction(await summarize(buildExtractionPrompt(entry, env.OWNER_UID, given, now, [], owner)));
        } catch {
          extraction = null;
        }
        if (extraction === null) summaryFailures += 1;
        pendings.push({ entry, given, extraction, upcoming: extraction?.events.filter((event) => isUpcoming(event, now)) ?? [] });
      }
      bySection.push({ title: section.title, pendings });
    }

    // Việc mới ⇒ gateway (cả lô; trùng fingerprint thì không tạo lại).
    const taskPayload: NewTask[] = [];
    const taskOwner: { pending: Pending; text: string; due: string | null }[] = [];
    for (const { pendings } of bySection) {
      for (const pending of pendings) {
        for (const task of pending.extraction?.tasks ?? []) {
          taskPayload.push({
            thread_id: pending.entry.thread.id,
            kind: "task",
            text: task.text,
            fingerprint: taskFingerprint(pending.entry.thread.id, "task", task.text),
            ...(task.dueDate ? { due_date: task.dueDate } : {}),
          });
          taskOwner.push({ pending, text: task.text, due: task.dueDate });
        }
      }
    }
    const newByPending = new Map<Pending, TaskRef[]>();
    const push = (pending: Pending, ref: TaskRef): void => {
      newByPending.set(pending, [...(newByPending.get(pending) ?? []), ref]);
    };
    if (tasksOk && taskPayload.length > 0) {
      try {
        const created = await gateway.createTasks(taskPayload);
        for (const [index, owner] of taskOwner.entries()) {
          const row = created[index];
          // Trùng (created: false) là việc đã theo dõi từ trước: nó nằm ở mục tồn, không tính là việc mới.
          if (row?.created && isTaskId(row.id)) {
            push(owner.pending, { text: owner.text, id: row.id, due: owner.due });
            tasksNew += 1;
          }
        }
      } catch (error) {
        tasksOk = false;
        tasksFailed = true;
        warnTasks("create", error);
      }
    }
    if (!tasksOk) {
      // Cách cũ: việc hiện dưới thread dạng chữ, hẹn hiện dạng dòng "Hẹn …"; không có số, không có nút.
      for (const { pendings } of bySection) {
        for (const pending of pendings) {
          for (const task of pending.extraction?.tasks ?? []) push(pending, { text: task.text, due: task.dueDate });
          for (const event of pending.upcoming) push(pending, { text: formatEventLine(event) });
        }
      }
    }

    // Việc cũ Claude thấy đã xong: chỉ nhận id nằm trong danh sách đã đưa cho đúng thread đó.
    const autoDoneIds = new Set<string>();
    const autoDoneItems: AutoDoneItem[] = [];
    if (tasksOk) {
      for (const { pendings } of bySection) {
        for (const pending of pendings) {
          for (const id of pending.extraction?.done ?? []) {
            const task = pending.given.find((item) => item.id === id);
            if (!task || autoDoneIds.has(id)) continue;
            try {
              await gateway.updateTask(id, { status: "done", done_by: "auto" });
              autoDoneIds.add(id);
              autoDoneItems.push(autoDoneItem(task.text, pending.entry.thread));
            } catch (error) {
              tasksFailed = true;
              warnTasks("done", error);
            }
          }
        }
      }
      autoDone = autoDoneItems.length;
    }

    const backlog = tasksOk ? buildBacklog(existing, now, autoDoneIds, texts.manualSource) : [];
    backlogCount = backlog.length;
    const sections: SectionDigest[] = bySection.map(({ title, pendings }) => ({
      title,
      items: pendings.map((pending): ThreadDigest => ({
        thread: pending.entry.thread,
        count: pending.entry.messages.length,
        tasks: pending.extraction === null ? null : (newByPending.get(pending) ?? []),
        awaiting: isAwaitingReply(pending.entry, env.OWNER_UID),
      })),
    }));

    stage = telegramOff ? "event" : "telegram";
    const parts = partitionDigest(buildDigest({ sections, backlog, autoDone: autoDoneItems }, now, texts));
    if (!telegramOff) {
      for (const part of parts) {
        await sendTelegram({
          botToken: env.TELEGRAM_BOT_TOKEN,
          chatId: env.DIGEST_TELEGRAM_CHAT_ID,
          text: part.text,
          ...(part.items.length > 0 ? { replyMarkup: buildKeyboard(part.items) } : {}),
          fetch: doFetch,
        });
      }
    }

    // Hẹn: lưu sau khi bản tin đã gửi (bản tin hỏng thì chạy lại vẫn đề xuất được), rồi mỗi hẹn MỚI một tin có nút.
    const proposals: EventProposal[] = [];
    if (tasksOk) {
      const eventPayload: NewTask[] = [];
      const eventOwner: { event: ExtractedEvent; pending: Pending }[] = [];
      // Hẹn telegram-alert đã báo trong ngày: bỏ. Không đọc được danh sách thì thà báo thừa.
      const known = bySection.some(({ pendings }) => pendings.some((pending) => pending.upcoming.length > 0))
        ? await gateway.listTasks({ kind: "event" }).catch((error: unknown) => { warnTasks("list_events", error); return []; })
        : [];
      for (const { pendings } of bySection) {
        for (const pending of pendings) {
          for (const event of pending.upcoming) {
            if (isKnownEvent(known, pending.entry.thread.id, event, true)) continue;
            eventPayload.push({
              thread_id: pending.entry.thread.id,
              kind: "event",
              text: event.title,
              fingerprint: taskFingerprint(pending.entry.thread.id, "event", event.title, event.start),
              event_start: toVnIso(event.start),
              event_end: toVnIso(event.end),
            });
            eventOwner.push({ event, pending });
          }
        }
      }
      if (eventPayload.length > 0) {
        let created: Awaited<ReturnType<typeof gateway.createTasks>> | null = null;
        // Chỉ phát sự kiện: lượt trước có thể đã lưu hẹn rồi phát hỏng, nên hẹn có sẵn mà còn mở vẫn được đưa vào.
        let stillOpen = new Set<string>();
        try {
          created = await gateway.createTasks(eventPayload);
          if (telegramOff && created.some((row) => !row.created)) {
            stillOpen = new Set((await gateway.listTasks({ status: "open", kind: "event" })).map((task) => task.id));
          }
        } catch (error) {
          tasksFailed = true;
          warnTasks("create_events", error);
        }
        for (const [index, owner] of eventOwner.entries()) {
          const row = created?.[index];
          if (!row || !isTaskId(row.id) || !(row.created || stillOpen.has(row.id))) continue;
          proposals.push({ id: row.id, text: formatEventProposal(owner.event, owner.pending.entry.thread) });
        }
      }
    }

    // Sự kiện không gắn một cuộc chat (chỉ key scope_all thấy). Chạy lại cùng ngày ⇒ trùng dedupe_key, server không phát lại.
    const payload = eventPayloadOf(parts, proposals);
    await sink.emit({
      type: "digest.morning",
      severity: "info",
      title: `Bản tin sáng · ${formatDateHeader(now)}`,
      summary: payload.summary,
      data: { threads, messages, tasks_new: tasksNew, auto_done: autoDone, backlog: backlogCount, telegram: !telegramOff, ...payload.data },
      dedupe_key: `digest.morning:${isoDayVN(now)}`,
    });
    if (telegramOff) {
      if (sink.counts().ok === 0) throw new EventNotEmittedError();
      events = proposals.length;
    } else {
      for (const proposal of proposals) {
        await sendTelegram({
          botToken: env.TELEGRAM_BOT_TOKEN,
          chatId: env.DIGEST_TELEGRAM_CHAT_ID,
          text: proposal.text,
          replyMarkup: buildEventKeyboard(proposal.id),
          fetch: doFetch,
        });
        events += 1;
      }
    }
    logger.info("telegram-digest sent", { parts: parts.length, summaryFailures, tasksNew, autoDone, backlog: backlogCount, events, tasksFailed, mediaOk, mediaSkip, mediaFallback });

    const msg = `threads=${threads} msgs=${messages} sum_fail=${summaryFailures} new=${tasksNew} done=${autoDone} backlog=${backlogCount} events=${events} media_ok=${mediaOk} media_skip=${mediaSkip}${tasksFailed ? " tasks_fail=1" : ""}${telegramOff ? " telegram=off" : ""} ${sink.summary()}`;
    await pushKuma(doFetch, kumaUrl, "up", msg);
    return result(true);
  } catch (error) {
    // Thông báo lỗi của các lib không chứa nội dung tin hay secret; vẫn chỉ log tên + thông báo.
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : "unknown error";
    logger.error("telegram-digest failed", { stage, error: name, detail: message });
    await pushKuma(doFetch, kumaUrl, "down", `failed at ${stage}: ${name}`);
    return result(false);
  }
}

export async function main(deps: JobDeps = { env: process.env }): Promise<number> {
  preferIpv4();
  const result = await runTelegramDigest(deps);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
