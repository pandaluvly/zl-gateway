// Client nhỏ cho API /v1 của zl-gateway (hợp đồng: openapi.yaml ở gốc repo).
// Chỉ phụ thuộc `fetch` có sẵn của Node 22. Không log apiKey, không đưa apiKey vào thông báo lỗi.

export type FetchFn = typeof fetch;

export type ClientOptions = Readonly<{
  /** Gốc của gateway, vd `http://zl-gateway:8790`. */
  baseUrl: string;
  /** Key dạng `zg_…`; gửi trong header `Authorization: Bearer`. */
  apiKey: string;
  /** Thay `fetch` (test, proxy). */
  fetch?: FetchFn;
  /** Quá hạn mỗi request, mặc định 30 giây. */
  timeoutMs?: number;
  /** Quá hạn tải một file (cả lúc tải lên lẫn tải về), mặc định 30 phút: video, file lớn tới vài GB cần lâu. */
  fileTimeoutMs?: number;
}>;

/** Thời điểm: chuỗi ISO 8601 hoặc Date (đổi sang ISO UTC). */
export type Time = string | Date;

export type Thread = {
  id: string;
  type: "group" | "user";
  name: string | null;
  tags: string[];
  member_count: number | null;
  last_message_at: string | null;
};
export type ThreadMember = { uid: string; name: string | null; role: "creator" | "admin" | "member"; left_at: string | null };
export type ThreadDetail = Thread & { members: ThreadMember[] };

export type Message = {
  msg_id: string;
  thread_id: string;
  sender_uid: string | null;
  sender_name: string | null;
  ts: string;
  type: string | null;
  text: string | null;
  attachment: Record<string, unknown> | null;
  recalled_at: string | null;
  /** File tải được của tin (ảnh, file, video, tin thoại, gif), null nếu không có. Tải bằng `downloadFile(msg_id)`. Gateway cũ (trước 18/12/2026) không trả trường này. */
  file?: MessageFile | null;
  /** Chữ máy nghe được từ tin thoại, có thể sai; rỗng là không có lời nào; null khi chưa nghe hay không phải tin thoại. */
  transcript?: string | null;
  /** Tin này trả lời tin nào (gateway từ 22/12/2026). */
  quote?: { msg_id: string | null; sender_uid: string | null; sender_name: string | null; text: string | null; ts: string | null } | null;
  /** Người được nhắc tên @: vị trí, độ dài đoạn tên trong `text`. */
  mentions?: { uid: string | null; pos: number; len: number }[];
  /** Cảm xúc thả vào tin, mỗi người một cảm xúc; `icon` là mã của Zalo (vd `/-heart`). */
  reactions?: { uid: string; icon: string; ts: string }[];
  /** Toạ độ của tin vị trí. */
  location?: { latitude: number; longitude: number; title: string | null } | null;
  /** Bình chọn của tin `group.poll`; chi tiết bằng `poll(msg_id)`. */
  poll?: { poll_id: string; action: string | null; question: string | null } | null;
  /** Chỉ có khi key phạm vi "tất cả" và gửi `include: "raw"`. */
  raw?: Record<string, unknown>;
};

export type MessageFile = {
  kind: "image" | "file" | "video" | "voice" | "gif";
  /** Tên file gốc; ảnh, video, tin thoại, gif thì `<msg_id>.<đuôi>`. */
  name: string;
  /** Cỡ (byte) Zalo khai báo, null nếu không biết. */
  size: number | null;
  ext: string | null;
  /** Số giây của video, tin thoại (gateway từ 22/12/2026); loại khác null. */
  duration?: number | null;
};
export type DownloadedFile = { bytes: Uint8Array; mediaType: string; filename: string };
/** File tới cỡ này gửi bằng base64 trong JSON (route cũ, mọi gateway đều có); lớn hơn thì tải lên thô. */
const BASE64_UPLOAD_MAX = 15 * 1024 * 1024;

export type Person = {
  uid: string;
  display_name: string | null;
  zalo_name: string | null;
  aliases: { alias: string; note: string | null }[];
};

export type ThreadFilter = { tags?: string[]; thread_ids?: string[] };

/** Loại sự kiện chung (danh sách đóng, khớp `EVENT_TYPES` của gateway). */
export const EVENT_TYPES = [
  "alert.urgent", "alert.quote", "alert.mention", "alert.waiting", "alert.appointment",
  "reply.draft",
  "digest.morning", "digest.evening", "digest.weekly",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
/** Loại đăng ký được cho webhook: `message.created` hoặc một loại sự kiện. */
export type WebhookEventType = "message.created" | EventType;
export type EventSeverity = "info" | "warn" | "urgent";
export type GatewayEvent = {
  id: string;
  type: EventType;
  created_at: string;
  /** Tên job đã phát. */
  source: string;
  severity: EventSeverity;
  /** Null: sự kiện không thuộc một chat (vd bản tin sáng). */
  thread_id: string | null;
  title: string;
  summary: string | null;
  msg_ids: string[];
  draft_id: string | null;
  data: Record<string, unknown>;
};
/** `summary` là tóm tắt (≤ 4000), không chép nguyên văn tin. `data` ≤ 8 KB khi chuỗi hoá. */
export type NewEvent = {
  type: EventType;
  source: string;
  severity: EventSeverity;
  title: string;
  summary?: string;
  thread_id?: string;
  msg_ids?: string[];
  /** Cần kèm `thread_id`; phải là nháp của đúng thread đó. */
  draft_id?: string;
  data?: Record<string, unknown>;
  dedupe_key?: string;
};
/** `created: false` khi trùng `(source, dedupe_key)` của chính key này: trả sự kiện đã có, gateway không phát lại. */
export type EmitEventResult = { id: string; created_at: string; created: boolean };
export type EventsParams = { after?: string; types?: EventType[]; limit?: number };
export type EventPage = { events: GatewayEvent[]; next_after: string };

export type Webhook = {
  id: string;
  url: string;
  thread_filter: ThreadFilter | null;
  events: WebhookEventType[];
  active: boolean;
  created_at: string;
  last_delivery_at: string | null;
  last_status: number | null;
};
export type WebhookCreated = { id: string; secret: string };

export type TaskKind = "task" | "event";
export type TaskStatus = "open" | "done" | "snoozed" | "dismissed";
export type TaskSource = "zalo" | "manual";
export type Task = {
  id: string;
  /** Null với việc `manual` (tự thêm, không gắn cuộc chat). */
  thread_id: string | null;
  thread_name: string | null;
  source: TaskSource;
  kind: TaskKind;
  text: string;
  /** Ngày `YYYY-MM-DD`. */
  due_date: string | null;
  event_start: string | null;
  event_end: string | null;
  status: TaskStatus;
  /** Ngày `YYYY-MM-DD`. */
  snooze_until: string | null;
  done_by: "panda" | "auto" | null;
  calendar_event_id: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
};
type NewTaskFields = { kind: TaskKind; text: string; fingerprint: string; due_date?: string; event_start?: Time; event_end?: Time };
/** Việc của một thread (`source` mặc định `zalo`, bắt buộc `thread_id`) hoặc việc tự thêm (`source: "manual"`, không `thread_id`). */
export type NewTask = (NewTaskFields & { thread_id: string; source?: "zalo" }) | (NewTaskFields & { source: "manual"; thread_id?: never });
export type TaskPatch = { status?: TaskStatus; snooze_until?: string; calendar_event_id?: string; done_by?: "panda" | "auto" };
export type TasksParams = { status?: TaskStatus; tag?: string; kind?: TaskKind; source?: TaskSource; limit?: number; cursor?: string };
export type TaskPage = { data: Task[]; next_cursor: string | null };

export type DraftStatus = "draft" | "approved" | "sent" | "rejected" | "failed";
export type Draft = {
  id: string;
  thread_id: string;
  thread_name: string | null;
  thread_type: "group" | "user";
  kind: DraftKind;
  options: DraftOptions;
  text: string;
  source: "llm" | "manual" | "auto_rule";
  status: DraftStatus;
  /** Mã tin Zalo trả về khi đã gửi. */
  zalo_msg_ids: string[];
  /** Tên key đã tạo nháp / đã bấm gửi. */
  created_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  sent_at: string | null;
  /** Mã lỗi ngắn khi `failed`. */
  error: string | null;
  created_at: string;
  /** Tệp kèm theo thứ tự thêm (không có byte). */
  files: DraftFile[];
};
export type DraftFile = {
  id: string;
  kind: "image" | "file";
  filename: string;
  media_type: string;
  size: number;
  width: number | null;
  height: number | null;
};
/**
 * Mọi loại file trừ chương trình và gói cài đặt (exe, apk, sh, js, html…). Ảnh, pdf, Office, txt, csv, zip phải đúng loại theo đuôi.
 * Tối đa 5 file một nháp; 100 MB một file và một nháp khi gateway cất file trên đĩa, không thì 20 MB một file, 25 MB một nháp.
 */
export type NewDraftFile = { filename: string; mediaType: string; bytes: Uint8Array };
/** `text` được rỗng khi nháp sẽ có file. */
export type NewDraft = { thread_id: string; text: string; source: "llm" | "manual"; kind?: DraftKind; options?: DraftOptions };
/**
 * `sticker`, `card`, `voice`: chữ rỗng. `forward`: chữ lấy từ tin gốc, không sửa được.
 * `voice` cần một file m4a hoặc aac; `video` cần một mp4 và một ảnh bìa jpg hoặc png (thêm bằng addDraftFile).
 */
export type DraftKind = "message" | "sticker" | "card" | "link" | "forward" | "voice" | "video";
export type DraftTextStyle = "b" | "i" | "u" | "s" | "c_db342e" | "c_f27806" | "c_f7b503" | "c_15a85f" | "f_13" | "f_18" | "lst_1" | "lst_2";
/** Mỗi loại chỉ nhận trường của nó. Vị trí @tên và định dạng tính theo UTF-16 (`String.length`). */
export type DraftOptions = {
  quote_msg_id?: string;
  /** Chỉ nhóm; `uid` "-1" là cả nhóm. */
  mentions?: { uid: string; pos: number; len: number }[];
  styles?: { start: number; len: number; st: DraftTextStyle }[];
  urgency?: 0 | 1 | 2;
  sticker_id?: number;
  cate_id?: number;
  type?: number;
  user_id?: string;
  url?: string;
  msg_id?: string;
  /** `video`: độ dài tính bằng giây. */
  duration?: number;
  /** `video`: `width` và `height` đi cùng nhau; không có thì lấy cỡ ảnh bìa. */
  width?: number;
  height?: number;
};
export type DraftsParams = { status?: DraftStatus; thread_id?: string; limit?: number };
/** `send_disabled`: gateway đang tắt gửi (SEND_MODE khác approve), nháp giữ nguyên. */
export type SendDraftResult = { status: "sent"; draft: Draft } | { status: "send_disabled" };

/** Thao tác thường trên Zalo (B3). `quick_message.*` là của cả tài khoản: không có `thread_id`, chỉ key phạm vi tất cả. */
export type ActionName =
  | "poll.create" | "poll.vote" | "poll.lock" | "poll.add_options" | "poll.share"
  | "reminder.create" | "reminder.edit" | "reminder.remove" | "note.create" | "note.edit"
  | "reaction.add" | "message.undo" | "message.recall" | "message.delete_for_me" | "message.delete_for_all"
  | "conversation.pin" | "conversation.unpin" | "conversation.mute" | "conversation.unmute" | "conversation.archive" | "conversation.unarchive"
  | "conversation.mark_unread" | "conversation.mark_read" | "label.add" | "label.remove"
  | "quick_message.add" | "quick_message.update" | "quick_message.remove";
export type ActionStatus = "draft" | "approved" | "done" | "failed" | "rejected";
export type Action = {
  id: string;
  thread_id: string | null;
  thread_name: string | null;
  thread_type: "group" | "user" | null;
  action: ActionName;
  params: Record<string, unknown>;
  status: ActionStatus;
  created_by: string | null;
  approved_by: string | null;
  approved_at: string | null;
  done_at: string | null;
  /** Thứ thao tác sẽ đụng tới, gateway tự tra: hiện cho người bấm xem trước khi chạy. */
  target: Record<string, unknown> | null;
  /** Zalo trả gì (dạng zca-js, có thể đổi). */
  result: unknown;
  error: string | null;
  created_at: string;
};
/** Tham số từng loại: xem `ActionCreate` trong openapi.yaml. */
export type NewAction = { action: ActionName; thread_id?: string; params?: Record<string, unknown> };
export type ActionsParams = { status?: ActionStatus; thread_id?: string; limit?: number };
export type RunActionResult = { status: "done"; action: Action } | { status: "send_disabled" };

export type ThreadPage = { data: Thread[]; next_cursor: string | null };
export type PersonPage = { data: Person[]; next_cursor: string | null };
export type MessagePage = { data: Message[]; next_cursor: string | null; last_cursor: string | null };
export type Health = { listener: string; last_message_at: string | null; db: "ok" | "down" };

export type ThreadsParams = { tag?: string; type?: "group" | "user"; q?: string; limit?: number; cursor?: string };
/** `order` mặc định `asc`: cũ trước. Muốn tin mới nhất thì `order: "desc"`. */
export type ThreadMessagesParams = { since?: Time; until?: Time; limit?: number; cursor?: string; include?: "raw"; order?: "asc" | "desc" };
export type MessagesParams = { tag?: string; sender?: string; since?: Time; limit?: number; cursor?: string; include?: "raw"; order?: "asc" | "desc" };
export type SearchParams = { q: string; tag?: string; thread?: string; sender?: string; from?: Time; to?: Time; limit?: number; include?: "raw" };
export type PeopleParams = { q?: string; limit?: number; cursor?: string };

/** Lỗi gọi gateway. `status` là mã HTTP (không có khi mạng lỗi hoặc quá hạn); `code` lấy từ body lỗi của gateway. */
export class ZaloGatewayError extends Error {
  constructor(message: string, readonly status: number | undefined, readonly code: string) {
    super(message);
    this.name = "ZaloGatewayError";
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

type Query = Record<string, string | number | Time | undefined>;

const queryString = (query: Query): string => {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    search.set(name, value instanceof Date ? value.toISOString() : String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
};

const toIso = (value: Time): string => value instanceof Date ? value.toISOString() : value;

const errorFields = (body: unknown): { code?: string; message?: string } => {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return {
    ...(typeof error?.code === "string" ? { code: error.code } : {}),
    ...(typeof error?.message === "string" ? { message: error.message } : {}),
  };
};

export function createClient(options: ClientOptions) {
  const { apiKey } = options;
  if (!apiKey) throw new TypeError("apiKey is required");
  const base = options.baseUrl.replace(/\/+$/, "");
  new URL(base); // sai địa chỉ thì báo ngay, không đợi đến lần gọi đầu
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fileTimeoutMs = options.fileTimeoutMs ?? 30 * 60_000;

  // Thông báo lỗi chỉ có phương thức + đường dẫn (không query: có thể chứa từ khoá tìm kiếm) và không bao giờ có apiKey.
  const fail = (method: string, path: string, detail: string, status: number | undefined, code: string): ZaloGatewayError =>
    new ZaloGatewayError(`${method} ${path} failed: ${detail}`.replaceAll(apiKey, "[redacted]"), status, code);

  async function request<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, query: Query = {}, body?: unknown): Promise<T> {
    return (await send<T>(method, path, query, body)).data;
  }

  async function send<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, query: Query = {}, body?: unknown): Promise<{ status: number; data: T }> {
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${apiKey}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await doFetch(`${base}${path}${queryString(query)}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw timedOut
        ? fail(method, path, `timeout after ${timeoutMs}ms`, undefined, "timeout")
        : fail(method, path, "network error", undefined, "network_error");
    }
    if (!response.ok) {
      const parsed = await response.json().then(errorFields, () => ({}) as ReturnType<typeof errorFields>);
      const code = parsed.code ?? "http_error";
      throw fail(method, path, `HTTP ${response.status} ${code}${parsed.message ? `: ${parsed.message}` : ""}`, response.status, code);
    }
    if (response.status === 204) return { status: 204, data: undefined as T };
    try {
      return { status: response.status, data: (await response.json()) as T };
    } catch {
      throw fail(method, path, "response is not valid JSON", response.status, "invalid_response");
    }
  }

  const segment = encodeURIComponent;

  /** Tên file từ `Content-Disposition: attachment; filename*=UTF-8''…`; không có thì null. */
  const dispositionName = (header: string | null): string | null => {
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header ?? "")?.[1];
    if (!encoded) return null;
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      return null;
    }
  };

  /** Tải byte (không phải JSON). Lỗi HTTP vẫn là JSON như mọi route. Quá hạn `fileTimeoutMs` (mặc định 30 phút): file có thể tới 2 GB. */
  async function download(path: string): Promise<DownloadedFile> {
    const downloadTimeout = Math.max(timeoutMs, fileTimeoutMs);
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method: "GET",
        headers: { accept: "*/*", authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(downloadTimeout),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw timedOut
        ? fail("GET", path, `timeout after ${downloadTimeout}ms`, undefined, "timeout")
        : fail("GET", path, "network error", undefined, "network_error");
    }
    if (!response.ok) {
      const parsed = await response.json().then(errorFields, () => ({}) as ReturnType<typeof errorFields>);
      const code = parsed.code ?? "http_error";
      throw fail("GET", path, `HTTP ${response.status} ${code}${parsed.message ? `: ${parsed.message}` : ""}`, response.status, code);
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw timedOut
        ? fail("GET", path, `timeout after ${downloadTimeout}ms`, undefined, "timeout")
        : fail("GET", path, "network error", undefined, "network_error");
    }
    return {
      bytes,
      mediaType: response.headers.get("content-type") ?? "application/octet-stream",
      filename: dispositionName(response.headers.get("content-disposition")) ?? "file",
    };
  }

  /** Tải lên thô (`PUT …/files?filename=`), cho file lớn hơn trần base64. Gateway trước 22/12/2026 không có route này (404). */
  async function upload(path: string, file: NewDraftFile): Promise<DraftFile> {
    const timeout = Math.max(timeoutMs, fileTimeoutMs);
    let response: Response;
    try {
      response = await doFetch(`${base}${path}${queryString({ filename: file.filename })}`, {
        method: "PUT",
        // fetch tự đặt Content-Length cho thân Uint8Array (gateway bắt buộc có).
        headers: { accept: "application/json", authorization: `Bearer ${apiKey}`, "content-type": file.mediaType || "application/octet-stream" },
        body: file.bytes as unknown as BodyInit,
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw timedOut ? fail("PUT", path, `timeout after ${timeout}ms`, undefined, "timeout") : fail("PUT", path, "network error", undefined, "network_error");
    }
    if (!response.ok) {
      const parsed = await response.json().then(errorFields, () => ({}) as ReturnType<typeof errorFields>);
      const code = parsed.code ?? "http_error";
      throw fail("PUT", path, `HTTP ${response.status} ${code}${parsed.message ? `: ${parsed.message}` : ""}`, response.status, code);
    }
    return (await response.json()) as DraftFile;
  }

  return {
    /** `GET /healthz` — không cần key; 503 (DB hỏng) cũng ném lỗi. */
    healthz: (): Promise<Health> => request("GET", "/healthz"),

    threads: (params: ThreadsParams = {}): Promise<ThreadPage> => request("GET", "/v1/threads", params),
    thread: (id: string): Promise<ThreadDetail> => request("GET", `/v1/threads/${segment(id)}`),
    threadMessages: (id: string, params: ThreadMessagesParams = {}): Promise<MessagePage> =>
      request("GET", `/v1/threads/${segment(id)}/messages`, params),

    messages: (params: MessagesParams = {}): Promise<MessagePage> => request("GET", "/v1/messages", params),

    /**
     * Đọc lần lượt từng trang của `GET /v1/messages` cho tới khi `next_cursor` là null.
     * Mỗi trang kèm `last_cursor`: lưu lại để lần sau đọc tiếp từ chỗ dừng (truyền vào `cursor`).
     */
    async *messagePages(params: MessagesParams = {}): AsyncGenerator<MessagePage, void, undefined> {
      let cursor = params.cursor;
      for (;;) {
        const page: MessagePage = await request("GET", "/v1/messages", { ...params, cursor });
        yield page;
        if (page.next_cursor === null) return;
        if (page.next_cursor === cursor) throw fail("GET", "/v1/messages", "server repeated the same cursor", undefined, "invalid_response");
        cursor = page.next_cursor;
      }
    },

    search: (params: SearchParams): Promise<{ data: Message[] }> => request("GET", "/v1/search", params),

    /**
     * Tải file/hình của một tin (chỉ khi `message.file` khác null). Gateway tải hộ từ Zalo, không lưu.
     * Lỗi: 404 `no_file`/`not_found`, 413 `file_too_large` (> 25 MB), 502 `file_unavailable` (link hết hạn…), 504 `file_timeout`.
     */
    downloadFile: (msgId: string): Promise<DownloadedFile> => download(`/v1/messages/${segment(msgId)}/file`),

    // Đọc thẳng từ Zalo (gateway từ 22/12/2026). Kết quả là dạng zca-js trả, có thể đổi theo Zalo.
    // 503 `zalo_unavailable` khi listener chưa kết nối, 502 `zalo_error`, 504 `zalo_timeout`.
    poll: (msgId: string): Promise<{ data: unknown }> => request("GET", `/v1/messages/${segment(msgId)}/poll`),
    reminders: (threadId: string, params: { page?: number; count?: number } = {}): Promise<{ data: unknown }> =>
      request("GET", `/v1/threads/${segment(threadId)}/reminders`, params),
    reminderResponses: (threadId: string, reminderId: string): Promise<{ data: unknown }> =>
      request("GET", `/v1/threads/${segment(threadId)}/reminders/${segment(reminderId)}/responses`),
    board: (groupId: string, params: { page?: number; count?: number } = {}): Promise<{ data: unknown }> =>
      request("GET", `/v1/threads/${segment(groupId)}/board`, params),
    pendingMembers: (groupId: string): Promise<{ data: unknown }> => request("GET", `/v1/threads/${segment(groupId)}/members/pending`),
    blockedMembers: (groupId: string, params: { page?: number; count?: number } = {}): Promise<{ data: unknown }> =>
      request("GET", `/v1/threads/${segment(groupId)}/members/blocked`, params),
    groupLink: (groupId: string): Promise<{ data: unknown }> => request("GET", `/v1/threads/${segment(groupId)}/link`),
    /** Ba route dưới và `conversations` chỉ cho key phạm vi "tất cả". */
    friends: (params: { page?: number; count?: number } = {}): Promise<{ data: unknown }> => request("GET", "/v1/friends", params),
    friendAliases: (params: { page?: number; count?: number } = {}): Promise<{ data: unknown }> => request("GET", "/v1/friends/aliases", params),
    sentFriendRequests: (): Promise<{ data: unknown }> => request("GET", "/v1/friends/sent-requests"),
    receivedFriendRequests: (): Promise<{ data: { uid: string; display_name: string | null; zalo_name: string | null; message: string | null; sent_at: string | null }[] }> => request("GET", "/v1/friends/received-requests"),
    conversations: (kind: "labels" | "pinned" | "muted" | "archived" | "hidden"): Promise<{ data: unknown }> => request("GET", `/v1/conversations/${kind}`),
    stickers: (q: string, limit?: number): Promise<{ data: unknown }> => request("GET", "/v1/stickers", limit === undefined ? { q } : { q, limit }),
    stickersDetail: (ids: number[]): Promise<{ data: unknown }> => request("GET", "/v1/stickers/detail", { ids: ids.join(",") }),

    people: (params: PeopleParams = {}): Promise<PersonPage> => request("GET", "/v1/people", params),
    person: (uid: string): Promise<Person> => request("GET", `/v1/people/${segment(uid)}`),

    /**
     * `secret` chỉ hiện một lần ở phản hồi này. `events` mặc định `["message.created"]`; loại khác cần key có quyền
     * `events-read` (không có thì 403). Bên nhận kiểm `X-Webhook-Signature-V2` = hex HMAC-SHA256(secret, `${X-Webhook-Timestamp}.${thân}`).
     */
    createWebhook: (input: { url: string; thread_filter?: ThreadFilter; events?: WebhookEventType[] }): Promise<WebhookCreated> =>
      request("POST", "/v1/webhooks", {}, input),
    listWebhooks: (): Promise<{ data: Webhook[] }> => request("GET", "/v1/webhooks"),
    deleteWebhook: (id: string): Promise<void> => request("DELETE", `/v1/webhooks/${segment(id)}`),

    /** Cần key có quyền `tasks`; không có thì 403 `forbidden`. */
    tasks: (params: TasksParams = {}): Promise<TaskPage> => request("GET", "/v1/tasks", params),
    /** Một lô 1..100 việc. Trùng (thread_id, fingerprint) thì `created: false` và trả id có sẵn; có thread ngoài phạm vi thì 404 cả lô. */
    createTasks: (items: NewTask[]): Promise<{ data: { id: string; created: boolean }[] }> =>
      request("POST", "/v1/tasks", {}, { items: items.map((item) => ({
        ...item,
        ...(item.event_start === undefined ? {} : { event_start: toIso(item.event_start) }),
        ...(item.event_end === undefined ? {} : { event_end: toIso(item.event_end) }),
      })) }),
    updateTask: (id: string, patch: TaskPatch): Promise<Task> => request("PATCH", `/v1/tasks/${segment(id)}`, {}, patch),

    /** Cần key có quyền `outbox`; không có thì 403 `forbidden`. Thread ngoài phạm vi: 404. Không gửi gì lên Zalo. */
    createDraft: (input: NewDraft): Promise<Draft> => request("POST", "/v1/outbox", {}, input),
    listDrafts: (params: DraftsParams = {}): Promise<{ data: Draft[] }> => request("GET", "/v1/outbox", params),
    getDraft: (id: string): Promise<Draft> => request("GET", `/v1/outbox/${segment(id)}`),
    /** Chỉ khi còn `draft`; không thì 409 `invalid_state`. */
    updateDraft: (id: string, text: string, options?: DraftOptions): Promise<Draft> =>
      request("PATCH", `/v1/outbox/${segment(id)}`, {}, options === undefined ? { text } : { text, options }),
    rejectDraft: (id: string): Promise<Draft> => request("POST", `/v1/outbox/${segment(id)}/reject`),
    /**
     * Thêm hình/file vào nháp còn `draft`. Không gửi gì lên Zalo. Lỗi: 409 `invalid_state`/`too_many_files`,
     * 413 `file_too_large`/`draft_too_large`, 415 `unsupported_media_type` (loại, đuôi, nội dung không khớp).
     */
    addDraftFile: (id: string, file: NewDraftFile): Promise<DraftFile> => file.bytes.byteLength <= BASE64_UPLOAD_MAX
      ? request("POST", `/v1/outbox/${segment(id)}/files`, {}, {
        filename: file.filename,
        media_type: file.mediaType,
        data_base64: Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength).toString("base64"),
      })
      : upload(`/v1/outbox/${segment(id)}/files`, file),
    /** Bỏ một tệp khỏi nháp còn `draft`. */
    removeDraftFile: (id: string, fileId: string): Promise<void> => request("DELETE", `/v1/outbox/${segment(id)}/files/${segment(fileId)}`),
    /**
     * Gửi thật lên Zalo (không rút lại được). 409 `send_disabled` trả `{ status: "send_disabled" }`;
     * lỗi khác (409 `invalid_state`/`no_recent_incoming`, `missing_file`, 429, 502 `send_failed`/`upload_failed`, 503…) ném `ZaloGatewayError` có `code`.
     */
    sendDraft: async (id: string): Promise<SendDraftResult> => {
      try {
        return { status: "sent", draft: await request<Draft>("POST", `/v1/outbox/${segment(id)}/send`, {}, { confirm: true }) };
      } catch (error) {
        if (error instanceof ZaloGatewayError && error.status === 409 && error.code === "send_disabled") return { status: "send_disabled" };
        throw error;
      }
    },

    /** Cần key có quyền `outbox`. Tạo nháp thao tác không đổi gì trên Zalo. */
    createAction: (input: NewAction): Promise<Action> => request("POST", "/v1/actions", {}, input),
    listActions: (params: ActionsParams = {}): Promise<{ data: Action[] }> => request("GET", "/v1/actions", params),
    getAction: (id: string): Promise<Action> => request("GET", `/v1/actions/${segment(id)}`),
    rejectAction: (id: string): Promise<Action> => request("POST", `/v1/actions/${segment(id)}/reject`),
    /**
     * Chạy thật trên Zalo (không rút lại được). Gateway chỉ biết key, không biết có người bấm hay không: app phải để người bấm. 409 `send_disabled` trả `{ status: "send_disabled" }`;
     * lỗi khác (409 `invalid_state`/`target_gone`/`no_recent_incoming`, 429, 502 `action_failed`/`result_unknown`, 503…) ném `ZaloGatewayError` có `code`.
     */
    runAction: async (id: string): Promise<RunActionResult> => {
      try {
        return { status: "done", action: await request<Action>("POST", `/v1/actions/${segment(id)}/run`, {}, { confirm: true }) };
      } catch (error) {
        if (error instanceof ZaloGatewayError && error.status === 409 && error.code === "send_disabled") return { status: "send_disabled" };
        throw error;
      }
    },

    /** Cần key có quyền `events`; không có thì 403 `forbidden`. Thread ngoài phạm vi: 404. */
    emitEvent: async (input: NewEvent): Promise<EmitEventResult> => {
      const { status, data } = await send<{ id: string; created_at: string }>("POST", "/v1/events", {}, input);
      return { ...data, created: status === 201 };
    },
    /** Cần key có quyền `events-read`. Đọc tiếp bằng `after: page.next_after`. */
    listEvents: (params: EventsParams = {}): Promise<EventPage> =>
      request("GET", "/v1/events", { after: params.after, limit: params.limit, types: params.types?.join(",") }),
    getEvent: (id: string): Promise<GatewayEvent> => request("GET", `/v1/events/${segment(id)}`),
  };
}

export type ZaloGatewayClient = ReturnType<typeof createClient>;
