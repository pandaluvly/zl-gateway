// Client nhỏ cho API /v1 của zl-gateway. Đọc tin; ghi ở /v1/tasks (key có quyền `tasks`), nháp tin /v1/outbox (quyền `outbox`)
// và sự kiện /v1/events (phát: quyền `can_emit_events`, đọc: `can_read_events`; spec 2026-12-17 §2.3).
// Không log key, không đưa key hay thân phản hồi vào thông báo lỗi.
import { z } from "zod";

export type FetchFn = typeof fetch;

const threadSchema = z.object({
  id: z.string(),
  type: z.string(),
  name: z.string().nullable(),
  tags: z.array(z.string()),
  member_count: z.number().nullable().optional(),
  last_message_at: z.string().nullable(),
});

const messageSchema = z.object({
  msg_id: z.string(),
  thread_id: z.string(),
  sender_uid: z.string().nullable(),
  sender_name: z.string().nullable(),
  ts: z.string(),
  type: z.string().nullable(),
  text: z.string().nullable(),
  recalled_at: z.string().nullable(),
  // Object của Zalo (href, title, params…) khi tin có tệp. Lỏng: chỉ consumers/lib/mediaAttach.ts rút trường cần; không log, không vào prompt.
  attachment: z.record(z.string(), z.unknown()).nullable().optional(),
  // Chữ máy nghe được từ tin thoại; gateway cũ không có trường này.
  transcript: z.string().nullable().optional(),
  // File gateway tải hộ được: chỉ giữ loại và số giây. Hình dạng lạ thì coi như không có, không làm hỏng cả trang tin.
  file: z.object({ kind: z.string(), duration: z.number().nullable().optional() }).nullable().optional().catch(null),
});

// Chỉ cho job cần đọc `raw`. Lỏng (unknown): người gọi tự rút đúng trường cần, không để raw đi tiếp.
const rawMessageSchema = messageSchema.extend({ raw: z.unknown().optional() });

// Tin kèm `attachment`: từ 17/12/2026 messageSchema đã giữ trường này; tên cũ giữ cho người gọi sẵn có.
const attachmentMessageSchema = messageSchema;

const taskSchema = z.object({
  id: z.string(),
  /** Null với việc `manual` (chủ hộp thư tự thêm, không gắn cuộc chat). */
  thread_id: z.string().nullable(),
  thread_name: z.string().nullable(),
  source: z.enum(["zalo", "manual"]),
  kind: z.enum(["task", "event"]),
  text: z.string(),
  due_date: z.string().nullable(),
  event_start: z.string().nullable(),
  event_end: z.string().nullable(),
  status: z.enum(["open", "done", "snoozed", "dismissed"]),
  snooze_until: z.string().nullable(),
  done_by: z.enum(["panda", "auto"]).nullable(),
  calendar_event_id: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  closed_at: z.string().nullable(),
});

const personSchema = z.object({
  uid: z.string(),
  display_name: z.string().nullable(),
  zalo_name: z.string().nullable(),
  aliases: z.array(z.object({ alias: z.string(), note: z.string().nullable() })),
});

const searchSchema = z.object({ data: z.array(messageSchema) });

/** Tham số của GET /v1/search theo route thật: q 2–200, from/to là mốc thời gian (from gồm, to không gồm), limit 1–100. */
const searchParamsSchema = z.object({
  q: z.string().min(2).max(200),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  limit: z.number().int().min(1).max(100),
});

const draftSchema = z.object({
  id: z.string(),
  thread_id: z.string(),
  thread_name: z.string().nullable(),
  thread_type: z.enum(["group", "user"]),
  text: z.string(),
  source: z.enum(["llm", "manual", "auto_rule"]),
  status: z.enum(["draft", "approved", "sent", "rejected", "failed"]),
  created_by: z.string().nullable(),
  approved_by: z.string().nullable(),
  approved_at: z.string().nullable(),
  sent_at: z.string().nullable(),
  error: z.string().nullable(),
  created_at: z.string(),
});
const draftListSchema = z.object({ data: z.array(draftSchema) });

const createdSchema = z.object({ data: z.array(z.object({ id: z.string(), created: z.boolean() })) });

/** Danh sách đóng các loại sự kiện (spec 2026-12-17 §2.2). Thêm loại mới = sửa spec và hằng này. */
export const EVENT_TYPES = [
  "alert.urgent",
  "alert.quote",
  "alert.mention",
  "alert.waiting",
  "alert.appointment",
  "reply.draft",
  "digest.morning",
  "digest.evening",
  "digest.weekly",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type EventSeverity = "info" | "warn" | "urgent";

/** Giới hạn của POST /v1/events. */
export const EVENT_TITLE_MAX = 200;
export const EVENT_SUMMARY_MAX = 4000;
export const EVENT_MSG_IDS_MAX = 50;
export const EVENT_DATA_MAX_BYTES = 8 * 1024;
const EVENT_SOURCE = /^[a-z0-9-]{1,40}$/;
const EVENT_ID = /^\d{1,18}$/;
/** Server lưu id kiểu bigint; nhận cả số lẫn chuỗi, trả ra chuỗi. */
const bigintId = z.union([z.string().regex(EVENT_ID), z.number().int().nonnegative()]).transform(String);

const emittedSchema = z.object({ id: bigintId, created_at: z.string() });

const eventSchema = z.object({
  id: bigintId,
  type: z.string(),
  created_at: z.string(),
  source: z.string(),
  thread_id: z.string().nullable(),
  severity: z.enum(["info", "warn", "urgent"]),
  title: z.string(),
  summary: z.string().nullable(),
  msg_ids: z.array(z.string()),
  draft_id: bigintId.nullable(),
  data: z.record(z.string(), z.unknown()),
});
const eventListSchema = z.object({ events: z.array(eventSchema), next_after: bigintId.nullable() });

const pageSchema = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item), next_cursor: z.string().nullable() });

export type GatewayThread = z.infer<typeof threadSchema>;
export type GatewayMessage = z.infer<typeof messageSchema>;
export type GatewayRawMessage = z.infer<typeof rawMessageSchema>;
export type GatewayAttachmentMessage = z.infer<typeof attachmentMessageSchema>;
export type MessagePage<T> = Readonly<{ data: T[]; next_cursor: string | null }>;
export type GatewayTask = z.infer<typeof taskSchema>;
export type GatewayPerson = z.infer<typeof personSchema>;
export type GatewayDraft = z.infer<typeof draftSchema>;
export type DraftStatus = GatewayDraft["status"];
export type DraftFilter = Readonly<{ status?: DraftStatus; thread_id?: string; limit?: number }>;
/** `send_disabled`: gateway đang tắt gửi (SEND_MODE khác approve), nháp giữ nguyên `draft`. */
export type SendDraftResult = Readonly<{ status: "sent"; draft: GatewayDraft }> | Readonly<{ status: "send_disabled" }>;
export type TaskStatus = GatewayTask["status"];
export type TaskKind = GatewayTask["kind"];
export type TaskSource = GatewayTask["source"];

export type SearchParams = Readonly<{ q: string; from?: string; to?: string; limit: number }>;
export type TaskFilter = Readonly<{ status?: TaskStatus; tag?: string; kind?: TaskKind; source?: TaskSource }>;
type NewTaskFields = Readonly<{
  kind: TaskKind;
  text: string;
  fingerprint: string;
  due_date?: string;
  event_start?: string;
  event_end?: string;
}>;
/** Việc của một thread (bắt buộc `thread_id`) hoặc việc tự thêm `{ source: "manual" }` (không có `thread_id`). */
export type NewTask = (NewTaskFields & Readonly<{ thread_id: string; source?: "zalo" }>) | (NewTaskFields & Readonly<{ source: "manual"; thread_id?: never }>);
export type TaskPatch = Readonly<{
  status?: TaskStatus;
  snooze_until?: string;
  calendar_event_id?: string;
  done_by?: "panda" | "auto";
}>;
export type CreatedTask = Readonly<{ id: string; created: boolean }>;
export type EmitEventInput = Readonly<{
  type: EventType;
  /** Tên job phát (`^[a-z0-9-]{1,40}$`). */
  source: string;
  severity: EventSeverity;
  /** ≤ 200 ký tự. */
  title: string;
  /** ≤ 4.000 ký tự: chữ đã gửi Telegram, không nguyên văn tin Zalo. */
  summary?: string;
  thread_id?: string;
  /** ≤ 50 mã tin. */
  msg_ids?: readonly string[];
  draft_id?: string;
  /** ≤ 8 KB khi chuỗi hoá. */
  data?: Readonly<Record<string, unknown>>;
  /** Trùng `(source, dedupe_key)` ⇒ server trả sự kiện cũ, không phát lại. */
  dedupe_key?: string;
}>;
export type EmittedEvent = z.infer<typeof emittedSchema>;
export type GatewayEvent = z.infer<typeof eventSchema>;
export type EventPage = z.infer<typeof eventListSchema>;

export class GatewayError extends Error {
  /** `code` là mã lỗi máy đọc của gateway (vd `send_disabled`), chỉ có ở các đường outbox. */
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "GatewayError";
  }
}

export type GatewayOptions = Readonly<{
  baseUrl: string;
  apiKey: string;
  fetch?: FetchFn;
  timeoutMs?: number;
  /** Chặn vòng lặp phân trang vô hạn nếu server trả cursor lỗi. */
  maxPages?: number;
}>;

const THREAD_PAGE = 200;
const MESSAGE_PAGE = 500;
const TASK_PAGE = 500;
/** Một trang tìm người là đủ: tên đủ dài sẽ ra vài người. */
export const PEOPLE_PAGE = 20;
const SENDER_UID = /^\d{1,30}$/;
/** Giới hạn của POST /v1/tasks. */
export const MAX_TASKS_PER_REQUEST = 100;
const TASK_ID_PATH = /^\d{1,18}$/;
const DRAFT_ID_PATH = /^\d{1,18}$/;
/** Mã lỗi gateway hợp lệ: chữ thường và gạch dưới. Không đọc gì khác trong thân lỗi. */
const ERROR_CODE = /^[a-z_]{1,40}$/;
/** Trần `limit` của GET /v1/events. */
export const EVENT_PAGE_MAX = 200;

/** Kiểm thân POST /v1/events trước khi gọi (lỗi không chứa nội dung). Trả null khi hợp lệ, không thì tên trường sai. */
export function invalidEventField(input: EmitEventInput): string | null {
  if (!(EVENT_TYPES as readonly string[]).includes(input.type)) return "type";
  if (!EVENT_SOURCE.test(input.source)) return "source";
  if (!["info", "warn", "urgent"].includes(input.severity)) return "severity";
  if (input.title.trim() === "" || input.title.length > EVENT_TITLE_MAX) return "title";
  if (input.summary !== undefined && input.summary.length > EVENT_SUMMARY_MAX) return "summary";
  if (input.thread_id !== undefined && input.thread_id === "") return "thread_id";
  if (input.msg_ids !== undefined && (input.msg_ids.length > EVENT_MSG_IDS_MAX || input.msg_ids.some((id) => id === ""))) return "msg_ids";
  if (input.draft_id !== undefined && !EVENT_ID.test(input.draft_id)) return "draft_id";
  if (input.data !== undefined && Buffer.byteLength(JSON.stringify(input.data), "utf8") > EVENT_DATA_MAX_BYTES) return "data";
  if (input.dedupe_key !== undefined && (input.dedupe_key === "" || input.dedupe_key.length > 200)) return "dedupe_key";
  return null;
}

export function createGatewayClient(options: GatewayOptions) {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxPages = options.maxPages ?? 1_000;
  const base = options.baseUrl.replace(/\/+$/, "");

  async function call<T>(
    method: "GET" | "POST" | "PATCH",
    label: string,
    path: string,
    query: Record<string, string | undefined>,
    body: unknown,
    schema: z.ZodType<T>,
    /** Đọc `error.code` của thân lỗi (chỉ mã, không message). Mặc định không đọc thân lỗi. */
    readErrorCode = false,
  ): Promise<T> {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, value);
    const headers: Record<string, string> = { authorization: `Bearer ${options.apiKey}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await doFetch(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError") ? "timeout" : "network error";
      throw new GatewayError(`Gateway ${method} ${label} failed: ${reason}`);
    }
    if (!response.ok) {
      let code: string | undefined;
      if (readErrorCode) {
        // Chỉ lấy mã lỗi đúng dạng; message của server không đi vào lỗi hay log.
        const parsed = await response.json().catch(() => undefined) as { error?: { code?: unknown } } | undefined;
        const raw = parsed?.error?.code;
        code = typeof raw === "string" && ERROR_CODE.test(raw) ? raw : undefined;
      } else {
        // Không đọc thân lỗi: không đưa nội dung từ server vào log.
        await response.body?.cancel().catch(() => undefined);
      }
      throw new GatewayError(`Gateway ${method} ${label} failed: HTTP ${response.status}${code ? ` ${code}` : ""}`, response.status, code);
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      throw new GatewayError(`Gateway ${method} ${label} returned invalid JSON`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new GatewayError(`Gateway ${method} ${label} returned an unexpected shape`);
    return parsed.data;
  }

  const get = <T>(path: string, query: Record<string, string | undefined>, schema: z.ZodType<T>): Promise<T> =>
    call("GET", path, path, query, undefined, schema);

  async function allPages<T>(path: string, query: Record<string, string | undefined>, item: z.ZodType<T>): Promise<T[]> {
    const schema = pageSchema(item);
    const out: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      const result = await get(path, { ...query, cursor }, schema);
      out.push(...(result.data as T[]));
      if (!result.next_cursor) return out;
      if (result.next_cursor === cursor) throw new GatewayError(`Gateway GET ${path} repeated the same cursor`);
      cursor = result.next_cursor;
    }
    throw new GatewayError(`Gateway GET ${path} exceeded ${maxPages} pages`);
  }

  return {
    /** Mọi thread có nhãn `tag` (không truyền ⇒ mọi thread trong phạm vi key), đọc hết các trang. */
    listThreads: (tag?: string, type?: "group" | "user"): Promise<GatewayThread[]> =>
      allPages("/v1/threads", { tag, type, limit: String(THREAD_PAGE) }, threadSchema),

    /**
     * Thread có tên chứa `q` (không phân biệt hoa thường và dấu) trong phạm vi key, đọc hết các trang. Key `--all` trả cả group
     * không nhãn: người gọi tự lọc phạm vi (scope.ts). `q` không đưa vào thông báo lỗi.
     */
    searchThreads: (q: string): Promise<GatewayThread[]> =>
      allPages("/v1/threads", { q, limit: String(THREAD_PAGE) }, threadSchema),

    /** Luồng tin theo thời gian (tăng dần ts, msg_id) qua mọi thread có nhãn `tag`, từ `since`. */
    listMessages: (tag: string, since: string): Promise<GatewayMessage[]> =>
      allPages("/v1/messages", { tag, since, limit: String(MESSAGE_PAGE) }, messageSchema),

    /**
     * Như listMessages nhưng gửi `include=raw`. Server chỉ trả `raw` cho key phạm vi "all";
     * key khác vẫn trả tin bình thường, `raw` vắng mặt.
     */
    listMessagesWithRaw: (tag: string, since: string): Promise<GatewayRawMessage[]> =>
      allPages("/v1/messages", { tag, since, include: "raw", limit: String(MESSAGE_PAGE) }, rawMessageSchema),

    /** Tin do một người gửi (uid số) từ `since`, qua mọi thread trong phạm vi key (tăng dần). */
    listMessagesBySender: (uid: string, since: string): Promise<GatewayMessage[]> => {
      if (!SENDER_UID.test(uid)) return Promise.reject(new GatewayError("Gateway GET /v1/messages rejected a malformed sender uid"));
      return allPages("/v1/messages", { sender: uid, since, limit: String(MESSAGE_PAGE) }, messageSchema);
    },

    /** Tìm người theo tên/bí danh trong phạm vi key. Một trang tối đa 20 người; `q` không đưa vào thông báo lỗi. */
    listPeople: async (q: string): Promise<GatewayPerson[]> =>
      (await get("/v1/people", { q, limit: String(PEOPLE_PAGE) }, pageSchema(personSchema))).data,

    /** Tin của một thread từ `since` (gồm) tới `until` (không gồm, bỏ trống ⇒ tới nay), tăng dần. */
    listThreadMessages: (threadId: string, since: string, until?: string): Promise<GatewayMessage[]> =>
      allPages(`/v1/threads/${encodeURIComponent(threadId)}/messages`, { since, until, limit: String(MESSAGE_PAGE) }, messageSchema),

    /** Như listThreadMessages nhưng gửi `include=raw` (server chỉ trả `raw` cho key phạm vi "all"). */
    listThreadMessagesWithRaw: (threadId: string, since: string, until?: string): Promise<GatewayRawMessage[]> =>
      allPages(`/v1/threads/${encodeURIComponent(threadId)}/messages`, { since, until, include: "raw", limit: String(MESSAGE_PAGE) }, rawMessageSchema),

    /**
     * MỘT trang của GET /v1/messages (không theo nhãn: mọi thread trong phạm vi key) từ `since`, tăng dần, kèm `attachment`.
     * Người gọi tự quyết đọc tiếp bằng `next_cursor`, để không quét hết luồng tin khi chỉ cần vài tin đầu.
     */
    messagePage: async (query: Readonly<{ since: string; cursor?: string; limit?: number }>): Promise<MessagePage<GatewayAttachmentMessage>> => {
      const limit = Math.min(Math.max(Math.trunc(query.limit ?? MESSAGE_PAGE), 1), MESSAGE_PAGE);
      return get("/v1/messages", { since: query.since, cursor: query.cursor, limit: String(limit) }, pageSchema(attachmentMessageSchema));
    },

    /**
     * Tìm toàn văn trong tin của phạm vi key, mới nhất trước. Không phân trang: chỉ lấy tối đa `limit` tin.
     * Tham số sai (q ngoài 2–200, limit ngoài 1–100, mốc không phải thời gian) bị chặn trước khi gọi; lỗi không chứa `q`.
     */
    search: async (params: SearchParams): Promise<GatewayMessage[]> => {
      const parsed = searchParamsSchema.safeParse(params);
      if (!parsed.success) throw new GatewayError("Gateway GET /v1/search rejected invalid parameters");
      const { q, from, to, limit } = parsed.data;
      return (await get("/v1/search", { q, from, to, limit: String(limit) }, searchSchema)).data;
    },

    /** Việc/hẹn trong phạm vi key (cần quyền `tasks`), đọc hết các trang. */
    listTasks: (filter: TaskFilter = {}): Promise<GatewayTask[]> =>
      allPages("/v1/tasks", { status: filter.status, tag: filter.tag, kind: filter.kind, source: filter.source, limit: String(TASK_PAGE) }, taskSchema),

    /**
     * Tạo việc/hẹn, chia lô ≤ 100 (mỗi lô một transaction ở server). Kết quả cùng thứ tự `items`.
     * Trùng `fingerprint` ⇒ server trả id có sẵn với `created: false`.
     */
    createTasks: async (items: readonly NewTask[]): Promise<CreatedTask[]> => {
      const out: CreatedTask[] = [];
      for (let from = 0; from < items.length; from += MAX_TASKS_PER_REQUEST) {
        const batch = items.slice(from, from + MAX_TASKS_PER_REQUEST);
        const result = await call("POST", "/v1/tasks", "/v1/tasks", {}, { items: batch }, createdSchema);
        if (result.data.length !== batch.length) throw new GatewayError("Gateway POST /v1/tasks returned an unexpected shape");
        out.push(...result.data);
      }
      return out;
    },

    /** Tạo nháp trả lời (cần quyền `outbox`). Thread ngoài phạm vi key ⇒ GatewayError.status = 404. Không gửi gì lên Zalo. */
    createDraft: (input: Readonly<{ thread_id: string; text: string; source: "llm" | "manual" }>): Promise<GatewayDraft> =>
      call("POST", "/v1/outbox", "/v1/outbox", {}, input, draftSchema, true),

    /** Nháp trong phạm vi key, mới nhất trước (tối đa `limit`, mặc định của server 50). */
    listDrafts: async (filter: DraftFilter = {}): Promise<GatewayDraft[]> =>
      (await get("/v1/outbox", { status: filter.status, thread_id: filter.thread_id, limit: filter.limit === undefined ? undefined : String(filter.limit) }, draftListSchema)).data,

    getDraft: (id: string): Promise<GatewayDraft> => {
      if (!DRAFT_ID_PATH.test(id)) return Promise.reject(new GatewayError("Gateway GET /v1/outbox/:id rejected a malformed id"));
      return call("GET", "/v1/outbox/:id", `/v1/outbox/${id}`, {}, undefined, draftSchema, true);
    },

    /** Sửa chữ, chỉ khi còn `draft`; không thì GatewayError status 409, code `invalid_state`. */
    updateDraft: (id: string, text: string): Promise<GatewayDraft> => {
      if (!DRAFT_ID_PATH.test(id)) return Promise.reject(new GatewayError("Gateway PATCH /v1/outbox/:id rejected a malformed id"));
      return call("PATCH", "/v1/outbox/:id", `/v1/outbox/${id}`, {}, { text }, draftSchema, true);
    },

    /** Bỏ nháp (`draft` hoặc `approved`). */
    rejectDraft: (id: string): Promise<GatewayDraft> => {
      if (!DRAFT_ID_PATH.test(id)) return Promise.reject(new GatewayError("Gateway POST /v1/outbox/:id/reject rejected a malformed id"));
      return call("POST", "/v1/outbox/:id/reject", `/v1/outbox/${id}/reject`, {}, undefined, draftSchema, true);
    },

    /**
     * Gửi thật lên Zalo (không rút lại được). 409 `send_disabled` ⇒ `{ status: "send_disabled" }`, nháp giữ nguyên.
     * Lỗi khác ném GatewayError có `status` và `code` (`invalid_state`, `no_recent_incoming`, `rate_limited`, `send_failed`, `zalo_unavailable`…).
     */
    sendDraft: async (id: string): Promise<SendDraftResult> => {
      if (!DRAFT_ID_PATH.test(id)) throw new GatewayError("Gateway POST /v1/outbox/:id/send rejected a malformed id");
      try {
        return { status: "sent", draft: await call("POST", "/v1/outbox/:id/send", `/v1/outbox/${id}/send`, {}, { confirm: true }, draftSchema, true) };
      } catch (error) {
        if (error instanceof GatewayError && error.status === 409 && error.code === "send_disabled") return { status: "send_disabled" };
        throw error;
      }
    },

    /**
     * Phát một sự kiện (cần `can_emit_events`; thiếu ⇒ GatewayError status 403). Trùng `(source, dedupe_key)` ⇒ server trả 200
     * với sự kiện cũ, mới ⇒ 201; cả hai đều trả `{ id, created_at }`. Thân sai dạng bị chặn trước khi gọi.
     */
    emitEvent: (input: EmitEventInput): Promise<EmittedEvent> => {
      const bad = invalidEventField(input);
      if (bad !== null) return Promise.reject(new GatewayError(`Gateway POST /v1/events rejected an invalid ${bad}`));
      return call("POST", "/v1/events", "/v1/events", {}, input, emittedSchema, true);
    },

    /** Sự kiện có `id > after` (cũ tới mới), một trang (`limit` ≤ 200, mặc định của server 50). Cần `can_read_events`. */
    listEvents: (after: string, types?: readonly EventType[], limit?: number): Promise<EventPage> => {
      if (!/^\d{1,18}$/.test(after)) return Promise.reject(new GatewayError("Gateway GET /v1/events rejected a malformed cursor"));
      const size = limit === undefined ? undefined : String(Math.min(Math.max(Math.trunc(limit), 1), EVENT_PAGE_MAX));
      return call("GET", "/v1/events", "/v1/events", { after, types: types && types.length > 0 ? types.join(",") : undefined, limit: size }, undefined, eventListSchema, true);
    },

    /** Đổi trạng thái một việc. 404 ⇒ GatewayError.status = 404 (không có, hoặc ngoài phạm vi key). */
    updateTask: (id: string, patch: TaskPatch): Promise<GatewayTask> => {
      if (!TASK_ID_PATH.test(id)) return Promise.reject(new GatewayError("Gateway PATCH /v1/tasks/:id rejected a malformed id"));
      return call("PATCH", "/v1/tasks/:id", `/v1/tasks/${id}`, {}, patch, taskSchema);
    },
  };
}

export type GatewayClient = ReturnType<typeof createGatewayClient>;

/**
 * Tin cuối của một thread. API chỉ trả tin tăng dần, nên đọc từ ngay trước `last_message_at`
 * (mốc này = ts lớn nhất đã lưu) rồi lấy tin sau cùng.
 */
export async function latestMessage(client: GatewayClient, thread: GatewayThread): Promise<GatewayMessage | null> {
  if (!thread.last_message_at) return null;
  const at = Date.parse(thread.last_message_at);
  if (Number.isNaN(at)) return null;
  const messages = await client.listThreadMessages(thread.id, new Date(at - 60_000).toISOString());
  return messages.at(-1) ?? null;
}
