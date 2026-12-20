// API /v1 giả của zl-gateway, có phân trang cursor, chỉ cho test. /v1/tasks mô phỏng hành vi server thật
// (src/api/tasks.ts): quyền `tasks` (403), thread lạ ⇒ 404 cả lô, trùng fingerprint ⇒ created:false, PATCH kiểm trạng thái.
// /v1/outbox mô phỏng src/api/outbox.ts: thread ngoài danh sách ⇒ 404, chữ 1–2.000, PATCH/send chỉ khi `draft` (409 invalid_state),
// reject khi `draft|approved`, send: thiếu confirm ⇒ 400, `sendMode` khác approve ⇒ 409 send_disabled (nháp giữ nguyên).
// /v1/events mô phỏng spec 2026-12-17 §2.3: loại trong danh sách đóng, trùng (source, dedupe_key) ⇒ 200 sự kiện cũ, mới ⇒ 201;
// `eventsFail` ép mã lỗi (vd 403), `eventsThrow` ép lỗi mạng (fetch ném).
import { EVENT_TYPES, type GatewayDraft, type GatewayEvent, type GatewayMessage, type GatewayPerson, type GatewayTask, type GatewayThread } from "../lib/gateway.js";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const encode = (offset: number) => Buffer.from(String(offset)).toString("base64url");
const decode = (cursor: string | null) => (cursor ? Number(Buffer.from(cursor, "base64url").toString("utf8")) : 0);

const fold = (value: string): string => value.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();

export type FakeTask = GatewayTask & { fingerprint?: string };

export function createFakeGateway(
  baseUrl: string,
  apiKey: string,
  threads: GatewayThread[],
  messages: (GatewayMessage & { raw?: unknown; attachment?: Record<string, unknown> | null })[],
  pageSize = 2,
  initialTasks: FakeTask[] = [],
  people: GatewayPerson[] = [],
) {
  const state = {
    calls: [] as string[],
    fail: null as number | null,
    /** Chỉ /v1/tasks trả mã này (vd 403, 500). */
    tasksFail: null as number | null,
    tasks: [...initialTasks],
    /** Mỗi lượt POST /v1/tasks: số item trong lô. */
    postBatches: [] as number[],
    /** Mỗi lượt PATCH thành công hoặc 404: id + thân. */
    patches: [] as { id: string; body: Record<string, unknown>; status: number }[],
    nextId: 1000,
    clock: () => new Date().toISOString(),
    drafts: [] as GatewayDraft[],
    nextDraftId: 500,
    /** Như SEND_MODE của gateway: chỉ `approve` mới gửi. */
    sendMode: "off" as "off" | "approve" | "auto",
    /** Ép /send trả lỗi này (vd { status: 429, code: "rate_limited" }). */
    sendError: null as { status: number; code: string } | null,
    /** Chỉ /v1/outbox trả mã này (vd 403, 500). */
    outboxFail: null as number | null,
    /** Mỗi lần gọi /v1/outbox: method + path. */
    outboxCalls: [] as string[],
    /** Sự kiện đã ghi (cũ tới mới). */
    events: [] as (GatewayEvent & { dedupe_key: string | null })[],
    nextEventId: 1,
    /** Mỗi lượt POST /v1/events: thân gửi lên (kể cả khi bị từ chối). */
    eventPosts: [] as Record<string, unknown>[],
    /** Chỉ /v1/events trả mã này (vd 403, 500). */
    eventsFail: null as number | null,
    /** /v1/events ném lỗi như mất mạng. */
    eventsThrow: false,
  };
  const page = <T>(items: T[], cursor: string | null) => {
    const start = decode(cursor);
    const data = items.slice(start, start + pageSize);
    return json(200, { data, next_cursor: start + pageSize < items.length ? encode(start + pageSize) : null, last_cursor: null });
  };
  const sorted = [...messages].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || Number(a.msg_id) - Number(b.msg_id));
  // Giống server thật: `raw` chỉ ra khi có include=raw.
  const shape = (includeRaw: boolean) => ({ raw, attachment, ...rest }: GatewayMessage & { raw?: unknown; attachment?: Record<string, unknown> | null }) =>
    includeRaw && raw !== undefined ? { ...rest, attachment: attachment ?? null, raw } : { ...rest, attachment: attachment ?? null };

  const tasksHandle = (url: URL, init: RequestInit): Response => {
    const q = url.searchParams;
    const method = init.method ?? "GET";
    if (state.tasksFail) return json(state.tasksFail, { error: { code: state.tasksFail === 403 ? "forbidden" : "internal", message: "boom" } });
    const view = (task: FakeTask): GatewayTask => {
      const { fingerprint: _fingerprint, ...rest } = task;
      void _fingerprint;
      return rest;
    };
    if (method === "GET" && url.pathname === "/v1/tasks") {
      // Như server thật: `tag` loại việc manual (không có thread).
      const inTag = (task: FakeTask) => !q.get("tag") || (threads.find((t) => t.id === task.thread_id)?.tags ?? []).includes(q.get("tag")!);
      const list = state.tasks
        .filter((t) => (!q.get("status") || t.status === q.get("status")) && (!q.get("kind") || t.kind === q.get("kind")) && (!q.get("source") || t.source === q.get("source")) && inTag(t))
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || Number(a.id) - Number(b.id));
      return page(list.map(view), q.get("cursor"));
    }
    if (method === "POST" && url.pathname === "/v1/tasks") {
      const body = JSON.parse(String(init.body)) as { items: { source?: "zalo" | "manual"; thread_id?: string; kind: "task" | "event"; text: string; fingerprint: string; due_date?: string; event_start?: string; event_end?: string }[] };
      state.postBatches.push(body.items.length);
      if (body.items.length > 100) return json(400, { error: { code: "invalid_request", message: "too many" } });
      // Như server thật: manual ⇒ không có thread_id; zalo ⇒ bắt buộc.
      if (!body.items.every((item) => (item.source === "manual" ? item.thread_id === undefined : item.thread_id !== undefined))) {
        return json(400, { error: { code: "invalid_request", message: "bad source/thread_id" } });
      }
      if (!body.items.every((item) => item.thread_id === undefined || threads.some((t) => t.id === item.thread_id))) return json(404, { error: { code: "not_found", message: "Not found" } });
      const data = body.items.map((item) => {
        const existing = state.tasks.find((t) => (t.thread_id ?? null) === (item.thread_id ?? null) && t.fingerprint === item.fingerprint);
        if (existing) return { id: existing.id, created: false };
        const now = state.clock();
        const id = String(state.nextId++);
        state.tasks.push({
          id, thread_id: item.thread_id ?? null, thread_name: threads.find((t) => t.id === item.thread_id)?.name ?? null, source: item.source === "manual" ? "manual" : "zalo", kind: item.kind, text: item.text,
          due_date: item.due_date ?? null, event_start: item.event_start ?? null, event_end: item.event_end ?? null, status: "open",
          snooze_until: null, done_by: null, calendar_event_id: null, created_at: now, updated_at: now, closed_at: null, fingerprint: item.fingerprint,
        });
        return { id, created: true };
      });
      return json(200, { data });
    }
    const match = /^\/v1\/tasks\/([^/]+)$/.exec(url.pathname);
    if (method === "PATCH" && match?.[1]) {
      const id = match[1];
      const body = JSON.parse(String(init.body)) as { status?: GatewayTask["status"]; snooze_until?: string; calendar_event_id?: string; done_by?: "panda" | "auto" };
      const task = state.tasks.find((t) => t.id === id);
      if (!task) {
        state.patches.push({ id, body, status: 404 });
        return json(404, { error: { code: "not_found", message: "Not found" } });
      }
      const status = body.status ?? task.status;
      if ((body.status === "snoozed" && body.snooze_until === undefined) || (body.snooze_until !== undefined && status !== "snoozed") || (body.done_by !== undefined && status !== "done")) {
        state.patches.push({ id, body, status: 400 });
        return json(400, { error: { code: "invalid_request", message: "bad patch" } });
      }
      if (body.status !== undefined) {
        task.status = body.status;
        task.closed_at = body.status === "done" || body.status === "dismissed" ? (task.closed_at ?? state.clock()) : null;
        if (body.status !== "done") task.done_by = null;
        if (body.status !== "snoozed") task.snooze_until = null;
      }
      if (body.snooze_until !== undefined) task.snooze_until = body.snooze_until;
      if (body.done_by !== undefined) task.done_by = body.done_by;
      if (body.calendar_event_id !== undefined) task.calendar_event_id = body.calendar_event_id;
      task.updated_at = state.clock();
      state.patches.push({ id, body, status: 200 });
      return json(200, view(task));
    }
    return json(404, { error: { code: "not_found", message: "Not found" } });
  };

  const outboxHandle = (url: URL, init: RequestInit): Response => {
    const method = init.method ?? "GET";
    state.outboxCalls.push(`${method} ${url.pathname}`);
    if (state.outboxFail) return json(state.outboxFail, { error: { code: state.outboxFail === 403 ? "forbidden" : "internal", message: "boom" } });
    const body = init.body === undefined ? {} : JSON.parse(String(init.body)) as Record<string, unknown>;
    const validText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && value.length <= 2000;
    if (url.pathname === "/v1/outbox" && method === "POST") {
      const thread = threads.find((t) => t.id === body.thread_id);
      if (!thread) return json(404, { error: { code: "not_found", message: "Not found" } });
      if (!validText(body.text) || (body.source !== "llm" && body.source !== "manual")) return json(400, { error: { code: "invalid_request", message: "bad" } });
      const draft: GatewayDraft = {
        id: String(state.nextDraftId++), thread_id: thread.id, thread_name: thread.name, thread_type: thread.type === "group" ? "group" : "user", text: body.text.trim(),
        source: body.source, status: "draft", created_by: "test-key", approved_by: null, approved_at: null, sent_at: null, error: null, created_at: state.clock(),
      };
      state.drafts.push(draft);
      return json(201, draft);
    }
    if (url.pathname === "/v1/outbox" && method === "GET") {
      const q = url.searchParams;
      const limit = q.get("limit") === null ? 50 : Number(q.get("limit"));
      const list = state.drafts
        .filter((d) => (!q.get("status") || d.status === q.get("status")) && (!q.get("thread_id") || d.thread_id === q.get("thread_id")))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || Number(b.id) - Number(a.id))
        .slice(0, limit);
      return json(200, { data: list });
    }
    const match = /^\/v1\/outbox\/(\d+)(?:\/(reject|send))?$/.exec(url.pathname);
    const draft = match ? state.drafts.find((d) => d.id === match[1]) : undefined;
    if (!match || !draft) return json(404, { error: { code: "not_found", message: "Not found" } });
    const invalid = () => json(409, { error: { code: "invalid_state", message: "x" } });
    if (match[2] === undefined && method === "GET") return json(200, draft);
    if (match[2] === undefined && method === "PATCH") {
      if (!validText(body.text)) return json(400, { error: { code: "invalid_request", message: "bad" } });
      if (draft.status !== "draft") return invalid();
      draft.text = body.text.trim();
      return json(200, draft);
    }
    if (match[2] === "reject" && method === "POST") {
      if (draft.status !== "draft" && draft.status !== "approved") return invalid();
      draft.status = "rejected";
      return json(200, draft);
    }
    if (match[2] === "send" && method === "POST") {
      if (body.confirm !== true) return json(400, { error: { code: "invalid_request", message: "confirm" } });
      if (state.sendMode !== "approve") return json(409, { error: { code: "send_disabled", message: "Sending is disabled" } });
      if (draft.status !== "draft") return invalid();
      if (state.sendError) return json(state.sendError.status, { error: { code: state.sendError.code, message: "x" } });
      draft.status = "sent";
      draft.approved_by = "test-key";
      draft.approved_at = state.clock();
      draft.sent_at = state.clock();
      return json(200, draft);
    }
    return json(404, { error: { code: "not_found", message: "Not found" } });
  };

  const eventsHandle = (url: URL, init: RequestInit): Response => {
    const method = init.method ?? "GET";
    if (method === "POST" && url.pathname === "/v1/events") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      state.eventPosts.push(body);
      if (state.eventsFail) return json(state.eventsFail, { error: { code: state.eventsFail === 403 ? "forbidden" : "internal", message: "boom" } });
      const allowed = new Set(["type", "source", "severity", "title", "summary", "thread_id", "msg_ids", "draft_id", "data", "dedupe_key"]);
      const ok = Object.keys(body).every((key) => allowed.has(key))
        && (EVENT_TYPES as readonly string[]).includes(String(body.type))
        && typeof body.source === "string" && /^[a-z0-9-]{1,40}$/.test(body.source)
        && ["info", "warn", "urgent"].includes(String(body.severity))
        && typeof body.title === "string" && body.title.length >= 1 && body.title.length <= 200
        && (body.summary === undefined || (typeof body.summary === "string" && body.summary.length <= 4000))
        && (body.msg_ids === undefined || (Array.isArray(body.msg_ids) && body.msg_ids.length <= 50));
      if (!ok) return json(400, { error: { code: "invalid_request", message: "bad event" } });
      if (body.thread_id !== undefined && !threads.some((t) => t.id === body.thread_id)) return json(404, { error: { code: "not_found", message: "Not found" } });
      if (body.dedupe_key !== undefined) {
        const old = state.events.find((e) => e.source === body.source && e.dedupe_key === body.dedupe_key);
        if (old) return json(200, { id: old.id, created_at: old.created_at });
      }
      const event: GatewayEvent & { dedupe_key: string | null } = {
        id: String(state.nextEventId++), type: String(body.type), created_at: state.clock(), source: String(body.source), thread_id: (body.thread_id as string | undefined) ?? null,
        severity: body.severity as GatewayEvent["severity"], title: String(body.title), summary: (body.summary as string | undefined) ?? null,
        msg_ids: (body.msg_ids as string[] | undefined) ?? [], draft_id: body.draft_id === undefined ? null : String(body.draft_id),
        data: (body.data as Record<string, unknown> | undefined) ?? {}, dedupe_key: (body.dedupe_key as string | undefined) ?? null,
      };
      state.events.push(event);
      return json(201, { id: Number(event.id), created_at: event.created_at });
    }
    if (method === "GET" && url.pathname === "/v1/events") {
      if (state.eventsFail) return json(state.eventsFail, { error: { code: state.eventsFail === 403 ? "forbidden" : "internal", message: "boom" } });
      const q = url.searchParams;
      const after = Number(q.get("after") ?? "0");
      const types = q.get("types")?.split(",") ?? null;
      const limit = q.get("limit") === null ? 50 : Number(q.get("limit"));
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return json(400, { error: { code: "invalid_request", message: "bad limit" } });
      const list = state.events.filter((e) => Number(e.id) > after && (types === null || types.includes(e.type))).slice(0, limit);
      return json(200, { events: list.map((event) => ({ id: Number(event.id), type: event.type, created_at: event.created_at, source: event.source, thread_id: event.thread_id, severity: event.severity, title: event.title, summary: event.summary, msg_ids: event.msg_ids, draft_id: event.draft_id, data: event.data })), next_after: list.length > 0 ? Number(list.at(-1)!.id) : null });
    }
    return json(404, { error: { code: "not_found", message: "Not found" } });
  };

  const handle = async (url: URL, init: RequestInit = {}): Promise<Response> => {
    state.calls.push(url.pathname + url.search);
    if ((init.headers as Record<string, string>).authorization !== `Bearer ${apiKey}`) return json(401, { error: { code: "unauthorized" } });
    if (state.fail) return json(state.fail, { error: { code: "internal", message: "boom" } });
    if (url.pathname.startsWith("/v1/tasks")) return tasksHandle(url, init);
    if (url.pathname.startsWith("/v1/outbox")) return outboxHandle(url, init);
    if (url.pathname.startsWith("/v1/events")) {
      if (state.eventsThrow) throw new TypeError("fetch failed");
      return eventsHandle(url, init);
    }
    const q = url.searchParams;
    const since = q.get("since") ? Date.parse(q.get("since")!) : Number.NEGATIVE_INFINITY;
    if (url.pathname === "/v1/threads") {
      // Như route thật: q là chuỗi con của tên, không phân biệt hoa thường và dấu.
      const needle = q.get("q") === null ? null : fold(q.get("q")!);
      const list = threads.filter((t) => (!q.get("tag") || t.tags.includes(q.get("tag")!)) && (!q.get("type") || t.type === q.get("type")) && (needle === null || fold(t.name ?? "").includes(needle)));
      return page(list, q.get("cursor"));
    }
    if (url.pathname === "/v1/messages") {
      const tag = q.get("tag");
      const inTag = new Set(threads.filter((t) => !tag || t.tags.includes(tag)).map((t) => t.id));
      const sender = q.get("sender");
      if (sender !== null && !/^\d{1,30}$/.test(sender)) return json(400, { error: { code: "invalid_request", message: "bad sender" } });
      return page(sorted.filter((m) => inTag.has(m.thread_id) && (sender === null || m.sender_uid === sender) && Date.parse(m.ts) >= since).map(shape(q.get("include") === "raw")), q.get("cursor"));
    }
    if (url.pathname === "/v1/people") {
      // Như route thật: q là chuỗi con không phân biệt hoa thường và dấu, theo tên hoặc bí danh; limit 1–200.
      const needle = fold(q.get("q") ?? "");
      const size = q.get("limit") === null ? 100 : Number(q.get("limit"));
      if (!Number.isInteger(size) || size < 1 || size > 200) return json(400, { error: { code: "invalid_request", message: "bad limit" } });
      const hits = people.filter((p) => fold([p.display_name ?? "", p.zalo_name ?? "", ...p.aliases.map((a) => a.alias)].join(" ")).includes(needle));
      return json(200, { data: hits.slice(0, size), next_cursor: null });
    }
    if (url.pathname === "/v1/search") {
      // Như route thật: q 2–200; limit 1–100 (mặc định 50); from gồm, to không gồm; mới nhất trước; chỉ thread trong phạm vi (danh sách `threads`).
      const query = q.get("q") ?? "";
      const size = q.get("limit") === null ? 50 : Number(q.get("limit"));
      if (query.length < 2 || query.length > 200 || !Number.isInteger(size) || size < 1 || size > 100) return json(400, { error: { code: "invalid_request", message: "bad query" } });
      const from = q.get("from") ? Date.parse(q.get("from")!) : Number.NEGATIVE_INFINITY;
      const to = q.get("to") ? Date.parse(q.get("to")!) : Number.POSITIVE_INFINITY;
      const terms = fold(query).split(/\s+/).filter(Boolean);
      const inScope = new Set(threads.map((t) => t.id));
      const hits = sorted
        .filter((m) => inScope.has(m.thread_id) && Date.parse(m.ts) >= from && Date.parse(m.ts) < to && terms.every((term) => fold(m.text ?? "").includes(term)))
        .reverse()
        .slice(0, size);
      return json(200, { data: hits.map(shape(false)) });
    }
    const match = /^\/v1\/threads\/([^/]+)\/messages$/.exec(url.pathname);
    if (match?.[1]) {
      const id = decodeURIComponent(match[1]);
      if (!threads.some((t) => t.id === id)) return json(404, { error: { code: "not_found" } });
      // Như route thật: since gồm, until không gồm; include=raw.
      const until = q.get("until") ? Date.parse(q.get("until")!) : Number.POSITIVE_INFINITY;
      return page(sorted.filter((m) => m.thread_id === id && Date.parse(m.ts) >= since && Date.parse(m.ts) < until).map(shape(q.get("include") === "raw")), q.get("cursor"));
    }
    return json(404, { error: { code: "not_found" } });
  };

  return { state, handles: (url: URL) => url.toString().startsWith(baseUrl), handle };
}
