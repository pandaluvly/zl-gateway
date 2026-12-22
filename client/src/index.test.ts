import { describe, expect, it, vi } from "vitest";
import { createClient, ZaloGatewayError, type MessagePage } from "./index.js";

const KEY = `zg_${"k".repeat(43)}`;
const BASE = "http://gateway.test:8790";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const errorBody = (code: string, message: string) => ({ error: { code, message } });

type Call = { url: URL; init: RequestInit };
const setup = (handler: (call: Call) => Response | Promise<Response>, timeoutMs?: number) => {
  const calls: Call[] = [];
  const fetchFake = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: new URL(String(input)), init: init ?? {} };
    calls.push(call);
    return handler(call);
  });
  const client = createClient({ baseUrl: `${BASE}/`, apiKey: KEY, fetch: fetchFake as never, ...(timeoutMs ? { timeoutMs } : {}) });
  return { client, calls, fetchFake };
};

const page = (ids: string[], next: string | null, last = next): MessagePage => ({
  data: ids.map((id) => ({ msg_id: id, thread_id: "t", sender_uid: null, sender_name: null, ts: "2026-12-01T00:00:00.000Z", type: null, text: id, attachment: null, recalled_at: null })),
  next_cursor: next,
  last_cursor: last,
});

describe("requests", () => {
  it("sends the key as a Bearer header and builds URLs without a double slash", async () => {
    const { client, calls } = setup(() => json({ data: [], next_cursor: null }));
    await client.threads();
    expect(calls[0]?.url.href).toBe(`${BASE}/v1/threads`);
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("encodes query params, formats Dates as ISO and skips undefined", async () => {
    const { client, calls } = setup(() => json({ data: [] }));
    await client.search({ q: "công việc & hạn=nộp", tag: "bep", from: new Date("2026-12-01T07:00:00+07:00"), to: "2026-12-02T00:00:00Z", limit: 20, thread: undefined });
    const { searchParams, pathname } = calls[0]?.url ?? new URL(BASE);
    expect(pathname).toBe("/v1/search");
    expect(Object.fromEntries(searchParams)).toEqual({ q: "công việc & hạn=nộp", tag: "bep", from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00Z", limit: "20" });
    expect(calls[0]?.url.search).toContain("q=c%C3%B4ng+vi%E1%BB%87c+%26+h%E1%BA%A1n%3Dn%E1%BB%99p");
  });

  it("encodes path segments", async () => {
    const { client, calls } = setup(() => json({}));
    await client.thread("a/b c?d");
    await client.threadMessages("x#y", { include: "raw", limit: 5 });
    await client.person("u/1");
    await client.deleteWebhook("12");
    expect(calls.map((call) => call.url.pathname + call.url.search)).toEqual([
      "/v1/threads/a%2Fb%20c%3Fd", "/v1/threads/x%23y/messages?include=raw&limit=5", "/v1/people/u%2F1", "/v1/webhooks/12",
    ]);
  });

  it("calls healthz, listWebhooks and createWebhook with the right method and body", async () => {
    const { client, calls } = setup(({ url }) => (url.pathname === "/v1/webhooks" && calls.length === 3 ? json({ id: "1", secret: "s" }, 201) : json({ data: [] })));
    await client.healthz();
    await client.listWebhooks();
    const created = await client.createWebhook({ url: "http://10.0.0.5/h", thread_filter: { tags: ["bep"] } });
    expect(created).toEqual({ id: "1", secret: "s" });
    expect(calls.map((call) => `${call.init.method} ${call.url.pathname}`)).toEqual(["GET /healthz", "GET /v1/webhooks", "POST /v1/webhooks"]);
    expect(JSON.parse(String(calls[2]?.init.body))).toEqual({ url: "http://10.0.0.5/h", thread_filter: { tags: ["bep"] } });
    expect(new Headers(calls[2]?.init.headers).get("content-type")).toBe("application/json");
  });

  it("resolves deleteWebhook on 204 without reading a body", async () => {
    const { client } = setup(() => new Response(null, { status: 204 }));
    await expect(client.deleteWebhook("1")).resolves.toBeUndefined();
  });
});

describe("messagePages", () => {
  it("follows next_cursor until null, passing the previous cursor each time", async () => {
    const pages = { first: page(["a", "b"], "c1"), c1: page(["c", "d"], "c2"), c2: page(["e"], null, "c3") };
    const { client, calls } = setup(({ url }) => json(pages[(url.searchParams.get("cursor") ?? "first") as keyof typeof pages]));
    const seen: string[] = [];
    let last = "";
    for await (const result of client.messagePages({ tag: "bep", since: "2026-12-01T00:00:00Z", limit: 2 })) {
      seen.push(...result.data.map((message) => message.msg_id));
      last = result.last_cursor ?? last;
    }
    expect(seen).toEqual(["a", "b", "c", "d", "e"]);
    expect(last).toBe("c3");
    expect(calls.map((call) => call.url.searchParams.get("cursor"))).toEqual([null, "c1", "c2"]);
    expect(calls.every((call) => call.url.searchParams.get("tag") === "bep" && call.url.searchParams.get("limit") === "2")).toBe(true);
  });

  it("makes exactly one request when the first page is the last", async () => {
    const { client, fetchFake } = setup(() => json(page([], null, null)));
    const results = [];
    for await (const result of client.messagePages()) results.push(result);
    expect(results).toHaveLength(1);
    expect(fetchFake).toHaveBeenCalledTimes(1);
  });

  it("starts from a given cursor and stops reading when the consumer breaks", async () => {
    const { client, calls } = setup(() => json(page(["a"], "next")));
    for await (const result of client.messagePages({ cursor: "resume" })) {
      expect(result.data).toHaveLength(1);
      break;
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.searchParams.get("cursor")).toBe("resume");
  });

  it("throws instead of looping forever when the server repeats a cursor", async () => {
    const { client, fetchFake } = setup(() => json(page(["a"], "same")));
    await expect((async () => { for await (const result of client.messagePages()) void result; })()).rejects.toMatchObject({ code: "invalid_response" });
    expect(fetchFake).toHaveBeenCalledTimes(2);
  });

  it("surfaces an error from a later page after yielding the earlier ones", async () => {
    const { client } = setup(({ url }) => (url.searchParams.has("cursor") ? json(errorBody("internal", "Internal error"), 500) : json(page(["a"], "c1"))));
    const seen: string[] = [];
    await expect((async () => { for await (const result of client.messagePages()) seen.push(...result.data.map((m) => m.msg_id)); })()).rejects.toMatchObject({ status: 500, code: "internal" });
    expect(seen).toEqual(["a"]);
  });
});

describe("errors", () => {
  it.each([
    [401, "unauthorized", "Missing or invalid API key"],
    [404, "not_found", "Not found"],
    [500, "internal", "Internal error"],
  ])("throws ZaloGatewayError with status and code for HTTP %i", async (status, code, message) => {
    const { client } = setup(() => json(errorBody(code, message), status));
    const error = await client.thread("t").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZaloGatewayError);
    expect(error).toMatchObject({ name: "ZaloGatewayError", status, code });
    expect((error as Error).message).toBe(`GET /v1/threads/t failed: HTTP ${status} ${code}: ${message}`);
  });

  it("falls back to http_error when the error body is not the gateway shape", async () => {
    const { client } = setup(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(client.healthz()).rejects.toMatchObject({ status: 502, code: "http_error" });
  });

  it("reports a 503 healthz as an error like any other", async () => {
    const { client } = setup(() => json({ listener: "db_down", last_message_at: null, db: "down" }, 503));
    await expect(client.healthz()).rejects.toMatchObject({ status: 503, code: "http_error" });
  });

  it("maps a network failure to network_error with no status", async () => {
    const { client } = setup(() => { throw new TypeError(`fetch failed for ${KEY}`); });
    const error = await client.threads().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: undefined, code: "network_error" });
  });

  it("maps invalid JSON on a 200 to invalid_response", async () => {
    const { client } = setup(() => new Response("not json", { status: 200 }));
    await expect(client.threads()).rejects.toMatchObject({ status: 200, code: "invalid_response" });
  });

  it("times out when fetch never answers, honoring the abort signal", async () => {
    const { client } = setup(({ init }) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }), 25);
    const error = await client.threads().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZaloGatewayError);
    expect(error).toMatchObject({ status: undefined, code: "timeout", message: "GET /v1/threads failed: timeout after 25ms" });
  });

  it("never puts the API key or the query string in an error, even if the server echoes the key", async () => {
    const { client } = setup(() => json(errorBody("invalid_request", `bad key ${KEY}`), 400));
    const error = await client.search({ q: "bi mat" }).catch((caught: unknown) => caught as ZaloGatewayError);
    expect(error).toBeInstanceOf(ZaloGatewayError);
    const text = JSON.stringify(error, Object.getOwnPropertyNames(error));
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("bi mat");
    expect(text).toContain("[redacted]");
  });

  it("does not leak the key through the client object or console", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { client } = setup(() => json(errorBody("unauthorized", "no"), 401));
    await client.threads().catch(() => undefined);
    expect(JSON.stringify(Object.keys(client))).not.toContain(KEY);
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe("createClient", () => {
  it("rejects an empty key or a malformed base URL immediately", () => {
    expect(() => createClient({ baseUrl: BASE, apiKey: "" })).toThrow(TypeError);
    expect(() => createClient({ baseUrl: "not a url", apiKey: KEY })).toThrow(TypeError);
  });
});

describe("tasks", () => {
  it("lists with filters, creates a batch with ISO times, and patches by encoded id", async () => {
    const { client, calls } = setup(() => json({ data: [], next_cursor: null }));
    await client.tasks({ status: "open", kind: "event", tag: "bep", limit: 50 });
    await client.createTasks([{ thread_id: "g1", kind: "event", text: "Khảo sát", fingerprint: "f1", event_start: new Date("2026-12-18T02:00:00Z"), event_end: "2026-12-18T03:00:00Z" }]);
    await client.updateTask("12/3", { status: "snoozed", snooze_until: "2026-12-20" });
    expect(calls.map((call) => `${call.init.method} ${call.url.pathname}${call.url.search}`)).toEqual([
      "GET /v1/tasks?status=open&kind=event&tag=bep&limit=50", "POST /v1/tasks", "PATCH /v1/tasks/12%2F3",
    ]);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ items: [{ thread_id: "g1", kind: "event", text: "Khảo sát", fingerprint: "f1", event_start: "2026-12-18T02:00:00.000Z", event_end: "2026-12-18T03:00:00Z" }] });
    expect(JSON.parse(String(calls[2]?.init.body))).toEqual({ status: "snoozed", snooze_until: "2026-12-20" });
  });

  it("sends a manual task without thread_id, filters by source, and lists messages by sender", async () => {
    const { client, calls } = setup(() => json({ data: [], next_cursor: null, last_cursor: null }));
    await client.tasks({ source: "manual" });
    await client.createTasks([{ source: "manual", kind: "task", text: "Gọi lại", fingerprint: "manual-1" }]);
    await client.messages({ sender: "123456", since: "2026-12-01T00:00:00Z" });
    expect(calls.map((call) => `${call.init.method} ${call.url.pathname}${call.url.search}`)).toEqual([
      "GET /v1/tasks?source=manual", "POST /v1/tasks", "GET /v1/messages?sender=123456&since=2026-12-01T00%3A00%3A00Z",
    ]);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ items: [{ source: "manual", kind: "task", text: "Gọi lại", fingerprint: "manual-1" }] });
  });

  it("surfaces 403 forbidden as a ZaloGatewayError", async () => {
    const { client } = setup(() => json({ error: { code: "forbidden", message: "This key cannot use tasks" } }, 403));
    await expect(client.tasks()).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });
});

describe("outbox", () => {
  const draft = {
    id: "7", thread_id: "u1", thread_name: "Khách", thread_type: "user", text: "Dạ ok ạ", source: "llm", status: "draft",
    created_by: "bot", approved_by: null, approved_at: null, sent_at: null, error: null, created_at: "2026-12-17T01:00:00.000Z",
  };

  it("creates, lists, reads, edits and rejects drafts on the right routes", async () => {
    const { client, calls } = setup((call) => json(call.url.pathname === "/v1/outbox" && call.init.method === "GET" ? { data: [draft] } : draft, call.init.method === "POST" && call.url.pathname === "/v1/outbox" ? 201 : 200));
    expect(await client.createDraft({ thread_id: "u1", text: "Dạ ok ạ", source: "llm" })).toEqual(draft);
    expect((await client.listDrafts({ status: "draft", thread_id: "u1", limit: 5 })).data).toEqual([draft]);
    await client.getDraft("7");
    await client.updateDraft("7", "Dạ mai ạ");
    await client.rejectDraft("7");
    expect(calls.map((call) => `${call.init.method} ${call.url.pathname}${call.url.search}`)).toEqual([
      "POST /v1/outbox", "GET /v1/outbox?status=draft&thread_id=u1&limit=5", "GET /v1/outbox/7", "PATCH /v1/outbox/7", "POST /v1/outbox/7/reject",
    ]);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ thread_id: "u1", text: "Dạ ok ạ", source: "llm" });
    expect(JSON.parse(String(calls[3]?.init.body))).toEqual({ text: "Dạ mai ạ" });
  });

  it("sends with confirm: true and returns the sent draft", async () => {
    const { client, calls } = setup(() => json({ ...draft, status: "sent" }));
    expect(await client.sendDraft("7")).toEqual({ status: "sent", draft: { ...draft, status: "sent" } });
    expect(`${calls[0]?.init.method} ${calls[0]?.url.pathname}`).toBe("POST /v1/outbox/7/send");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ confirm: true });
  });

  it("returns send_disabled for 409 send_disabled and throws other errors with their code", async () => {
    const disabled = setup(() => json(errorBody("send_disabled", "off"), 409));
    expect(await disabled.client.sendDraft("7")).toEqual({ status: "send_disabled" });
    for (const [status, code] of [[409, "invalid_state"], [409, "no_recent_incoming"], [429, "rate_limited"], [502, "send_failed"], [503, "zalo_unavailable"]] as const) {
      const { client } = setup(() => json(errorBody(code, "x"), status));
      await expect(client.sendDraft("7")).rejects.toMatchObject({ status, code });
    }
  });
});

describe("events", () => {
  const event = {
    id: "12", type: "alert.urgent", created_at: "2026-12-17T01:00:00.000Z", source: "telegram-alert", severity: "urgent",
    thread_id: "g1", title: "Gấp", summary: "Khách hỏi gấp", msg_ids: ["m1"], draft_id: null, data: {},
  };

  it("emits an event and tells a new one (201) from a duplicate (200)", async () => {
    const created = setup(() => json({ id: "12", created_at: event.created_at }, 201));
    const input = { type: "alert.urgent", source: "telegram-alert", severity: "urgent", title: "Gấp", thread_id: "g1", dedupe_key: "alert.urgent:g1:m1" } as const;
    expect(await created.client.emitEvent(input)).toEqual({ id: "12", created_at: event.created_at, created: true });
    expect(`${created.calls[0]?.init.method} ${created.calls[0]?.url.pathname}`).toBe("POST /v1/events");
    expect(JSON.parse(String(created.calls[0]?.init.body))).toEqual(input);
    const duplicate = setup(() => json({ id: "12", created_at: event.created_at }, 200));
    expect(await duplicate.client.emitEvent(input)).toMatchObject({ id: "12", created: false });
    const forbidden = setup(() => json(errorBody("forbidden", "no"), 403));
    await expect(forbidden.client.emitEvent(input)).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  it("lists events after an id with a comma-joined type filter, and reads one", async () => {
    const { client, calls } = setup((call) => json(call.url.pathname === "/v1/events" ? { events: [event], next_after: "12" } : event));
    expect(await client.listEvents({ after: "11", types: ["alert.urgent", "reply.draft"], limit: 10 })).toEqual({ events: [event], next_after: "12" });
    await client.listEvents();
    expect(await client.getEvent("12")).toEqual(event);
    expect(calls.map((call) => `${call.url.pathname}${call.url.search}`)).toEqual([
      "/v1/events?after=11&limit=10&types=alert.urgent%2Creply.draft", "/v1/events", "/v1/events/12",
    ]);
  });

  it("sends the events a webhook subscribes to", async () => {
    const { client, calls } = setup(() => json({ id: "1", secret: "s" }, 201));
    await client.createWebhook({ url: "http://10.0.0.5/hook", events: ["reply.draft"] });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ url: "http://10.0.0.5/hook", events: ["reply.draft"] });
  });
});

describe("files", () => {
  it("downloads a message file as bytes, with the media type and the decoded file name", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const { client, calls } = setup(() => new Response(bytes, {
      headers: { "content-type": "application/pdf", "content-disposition": "attachment; filename*=UTF-8''B%C3%A1o%20gi%C3%A1.pdf" },
    }));
    const file = await client.downloadFile("123/4");
    expect(calls[0]?.url.pathname).toBe("/v1/messages/123%2F4/file");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(file).toEqual({ bytes, mediaType: "application/pdf", filename: "Báo giá.pdf" });
  });

  it("throws the gateway error code when a download fails", async () => {
    const { client } = setup(() => json(errorBody("file_unavailable", "The file server did not return the file"), 502));
    await expect(client.downloadFile("1")).rejects.toMatchObject({ status: 502, code: "file_unavailable" });
  });

  it("uploads a file larger than 15 MB as raw bytes with PUT and the name in the query", async () => {
    const { client, calls } = setup(() => json({ id: "10", kind: "file" }, 201));
    const bytes = new Uint8Array(16 * 1024 * 1024);
    expect(await client.addDraftFile("5", { filename: "clip quay.mp4", mediaType: "video/mp4", bytes })).toEqual({ id: "10", kind: "file" });
    expect(calls[0]?.init.method).toBe("PUT");
    expect(calls[0]?.url.pathname).toBe("/v1/outbox/5/files");
    expect(calls[0]?.url.searchParams.get("filename")).toBe("clip quay.mp4");
    expect(new Headers(calls[0]?.init.headers).get("content-type")).toBe("video/mp4");
    expect(calls[0]?.init.body).toBe(bytes);
  });

  it("uploads a draft file as base64 JSON and removes it by encoded ids", async () => {
    const { client, calls } = setup(({ init }) => (init.method === "DELETE" ? new Response(null, { status: 204 }) : json({ id: "9", kind: "file" }, 201)));
    const bytes = new Uint8Array(Buffer.from("%PDF-1.7"));
    expect(await client.addDraftFile("5", { filename: "bao-gia.pdf", mediaType: "application/pdf", bytes })).toEqual({ id: "9", kind: "file" });
    expect(calls[0]?.url.pathname).toBe("/v1/outbox/5/files");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ filename: "bao-gia.pdf", media_type: "application/pdf", data_base64: Buffer.from("%PDF-1.7").toString("base64") });
    await expect(client.removeDraftFile("5", "9")).resolves.toBeUndefined();
    expect(calls[1]?.url.pathname).toBe("/v1/outbox/5/files/9");
    expect(calls[1]?.init.method).toBe("DELETE");
  });
});
