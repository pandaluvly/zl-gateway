import { describe, expect, it } from "vitest";
import { createFakeGateway, type FakeTask } from "../testing/fakeGateway.js";
import { createGatewayClient, GatewayError, latestMessage, type GatewayMessage, type GatewayThread } from "./gateway.js";

const BASE = "http://gw.test";
const KEY = "zg_secret_key";
const t = (id: string, tags: string[], last: string | null = null): GatewayThread => ({ id, type: "group", name: id, tags, member_count: 2, last_message_at: last });
const m = (id: number, thread: string, ts: string): GatewayMessage =>
  ({ msg_id: String(id), thread_id: thread, sender_uid: "u", sender_name: "N", ts, type: "webchat", text: `t${id}`, recalled_at: null });

function client(fake: ReturnType<typeof createFakeGateway>, extra: Partial<Parameters<typeof createGatewayClient>[0]> = {}) {
  return createGatewayClient({
    baseUrl: `${BASE}/`,
    apiKey: KEY,
    fetch: (async (input: URL | RequestInfo, init?: RequestInit) => fake.handle(new URL(String(input)), init)) as typeof fetch,
    ...extra,
  });
}

describe("gateway client", () => {
  it("follows next_cursor through every page", async () => {
    const threads = [t("a", ["bep"]), t("b", ["bep"]), t("c", ["bep"]), t("d", ["khac"]), t("e", ["bep"])];
    const fake = createFakeGateway(BASE, KEY, threads, []);
    expect((await client(fake).listThreads("bep", "group")).map((x) => x.id)).toEqual(["a", "b", "c", "e"]);
    expect(fake.state.calls.filter((c) => c.startsWith("/v1/threads"))).toHaveLength(2);
    expect(fake.state.calls[0]).toContain("tag=bep");
    expect(fake.state.calls[0]).toContain("type=group");
  });

  it("reads the time-ordered stream from since, all pages", async () => {
    const messages = [m(1, "a", "2026-12-09T00:00:00Z"), m(2, "a", "2026-12-09T02:00:00Z"), m(3, "b", "2026-12-09T03:00:00Z"), m(4, "a", "2026-12-09T04:00:00Z"), m(5, "a", "2026-12-08T00:00:00Z")];
    const fake = createFakeGateway(BASE, KEY, [t("a", ["bep"]), t("b", ["bep"])], messages);
    const got = await client(fake).listMessages("bep", "2026-12-09T00:00:00.000Z");
    expect(got.map((x) => x.msg_id)).toEqual(["1", "2", "3", "4"]);
  });

  it("asks for include=raw only through listMessagesWithRaw, and the old calls never see raw", async () => {
    const withRaw = { ...m(1, "a", "2026-12-09T01:00:00Z"), raw: { mentions: [{ uid: "1", type: 0 }] } };
    const fake = createFakeGateway(BASE, KEY, [t("a", ["bep"])], [withRaw, m(2, "a", "2026-12-09T02:00:00Z")]);
    const plain = await client(fake).listMessages("bep", "2026-12-09T00:00:00.000Z");
    expect(plain.map((x) => "raw" in x)).toEqual([false, false]);
    expect(fake.state.calls.at(-1)).not.toContain("include");
    const raw = await client(fake).listMessagesWithRaw("bep", "2026-12-09T00:00:00.000Z");
    expect(fake.state.calls.at(-1)).toContain("include=raw");
    expect(raw[0]?.raw).toEqual({ mentions: [{ uid: "1", type: 0 }] });
    expect(raw[1]?.raw).toBeUndefined();
    // Chỉ route /v1/messages nhận include=raw; tin theo thread không có raw.
    expect((await client(fake).listThreadMessages("a", "2026-12-09T00:00:00.000Z")).map((x) => "raw" in x)).toEqual([false, false]);
  });

  it("lists every thread in scope when no tag is given", async () => {
    const fake = createFakeGateway(BASE, KEY, [t("a", ["bep"]), t("b", ["nang"]), t("c", [])], []);
    expect((await client(fake).listThreads()).map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(fake.state.calls.every((c) => !c.includes("tag="))).toBe(true);
  });

  it("listMessagesBySender: sends sender and since, reads every page, and refuses a malformed uid before calling", async () => {
    const from = (id: number, thread: string, sender: string, ts: string): GatewayMessage => ({ ...m(id, thread, ts), sender_uid: sender });
    const messages = [
      from(1, "a", "111", "2026-12-09T00:00:00Z"), from(2, "a", "222", "2026-12-09T01:00:00Z"), from(3, "b", "111", "2026-12-09T02:00:00Z"),
      from(4, "b", "111", "2026-12-09T03:00:00Z"), from(5, "a", "111", "2026-12-08T00:00:00Z"),
    ];
    const fake = createFakeGateway(BASE, KEY, [t("a", ["bep"]), t("b", ["bep"])], messages);
    const c = client(fake);
    expect((await c.listMessagesBySender("111", "2026-12-09T00:00:00.000Z")).map((x) => x.msg_id)).toEqual(["1", "3", "4"]);
    expect(fake.state.calls).toHaveLength(2);
    expect(fake.state.calls[0]).toContain("sender=111");
    expect(fake.state.calls[0]).toContain("since=2026-12-09T00%3A00%3A00.000Z");
    expect(fake.state.calls[0]).not.toContain("tag=");
    expect(await c.listMessagesBySender("999", "2026-12-09T00:00:00.000Z")).toEqual([]);
    const calls = fake.state.calls.length;
    for (const bad of ["abc", "", "1".repeat(31), "12 3"]) await expect(c.listMessagesBySender(bad, "2026-12-09T00:00:00.000Z")).rejects.toThrow(/malformed sender uid/);
    expect(fake.state.calls).toHaveLength(calls);
  });

  it("listPeople: sends q with limit 20, matches name or alias without accents, and parses the shape", async () => {
    const people = [
      { uid: "111", display_name: "Nguyễn Văn Bình", zalo_name: "Bình Nắng", aliases: [{ alias: "anh Bình sân khấu", note: null }] },
      { uid: "222", display_name: null, zalo_name: "Lan", aliases: [{ alias: "chị Lan ALPHA", note: "CRM 12" }] },
    ];
    const fake = createFakeGateway(BASE, KEY, [], [], 2, [], people);
    const c = client(fake);
    expect((await c.listPeople("binh")).map((p) => p.uid)).toEqual(["111"]);
    expect(fake.state.calls[0]).toBe("/v1/people?q=binh&limit=20");
    expect(await c.listPeople("alpha")).toEqual([people[1]]);
    expect(await c.listPeople("không ai")).toEqual([]);
    fake.state.fail = 500;
    const error = await c.listPeople("SECRETNAME").then(() => null, (e: unknown) => e as GatewayError);
    expect(error?.message).toBe("Gateway GET /v1/people failed: HTTP 500");
    expect(error?.message).not.toContain("SECRETNAME");
    const odd = createGatewayClient({ baseUrl: BASE, apiKey: KEY, fetch: (async () => new Response(JSON.stringify({ data: [{ uid: 1 }], next_cursor: null }))) as typeof fetch });
    await expect(odd.listPeople("x")).rejects.toThrow(/unexpected shape/);
  });

  it("search: sends q, from, to and limit, returns newest first in one call (no cursor)", async () => {
    const messages = [
      { ...m(1, "a", "2026-12-01T00:00:00Z"), text: "Báo giá ALPHA" },
      { ...m(2, "a", "2026-12-05T00:00:00Z"), text: "báo gia alpha chốt 40tr" },
      { ...m(3, "b", "2026-12-09T00:00:00Z"), text: "chuyện khác" },
      { ...m(4, "a", "2026-12-10T00:00:00Z"), text: "alpha bao gia lại" },
    ];
    const fake = createFakeGateway(BASE, KEY, [t("a", ["bep"]), t("b", ["bep"])], messages);
    const c = client(fake);
    expect((await c.search({ q: "bao gia alpha", limit: 40 })).map((x) => x.msg_id)).toEqual(["4", "2", "1"]);
    expect(fake.state.calls[0]).toBe("/v1/search?q=bao+gia+alpha&limit=40");
    const ranged = await c.search({ q: "alpha", from: "2026-12-02T00:00:00.000Z", to: "2026-12-10T00:00:00.000Z", limit: 1 });
    expect(ranged.map((x) => x.msg_id)).toEqual(["2"]);
    expect(fake.state.calls[1]).toContain("from=2026-12-02T00%3A00%3A00.000Z");
    expect(fake.state.calls[1]).toContain("to=2026-12-10T00%3A00%3A00.000Z");
    expect(fake.state.calls).toHaveLength(2);
  });

  it("search: refuses bad parameters before calling, and errors never contain the query", async () => {
    const fake = createFakeGateway(BASE, KEY, [t("a", ["bep"])], []);
    const c = client(fake);
    for (const bad of [{ q: "a", limit: 10 }, { q: "x".repeat(201), limit: 10 }, { q: "ok", limit: 0 }, { q: "ok", limit: 101 }, { q: "ok", limit: 1.5 }, { q: "ok", from: "hôm qua", limit: 10 }]) {
      await expect(c.search(bad)).rejects.toThrow(/invalid parameters/);
    }
    expect(fake.state.calls).toEqual([]);
    fake.state.fail = 500;
    const error = await c.search({ q: "bí mật SECRETQUERY", limit: 5 }).then(() => null, (e: unknown) => e as GatewayError);
    expect(error?.status).toBe(500);
    expect(error?.message).toBe("Gateway GET /v1/search failed: HTTP 500");
    expect(error?.message).not.toContain("SECRETQUERY");
  });

  it("finds the latest message of a quiet thread from last_message_at", async () => {
    const messages = [m(1, "a", "2026-11-01T00:00:00Z"), m(2, "a", "2026-11-20T10:00:00Z"), m(3, "a", "2026-11-20T10:00:30Z")];
    const fake = createFakeGateway(BASE, KEY, [t("a", ["bep"], "2026-11-20T10:00:30.000Z")], messages);
    expect((await latestMessage(client(fake), t("a", ["bep"], "2026-11-20T10:00:30.000Z")))?.msg_id).toBe("3");
    expect(await latestMessage(client(fake), t("a", ["bep"], null))).toBeNull();
  });

  it("throws a clear error on HTTP failure without the key", async () => {
    const fake = createFakeGateway(BASE, KEY, [], []);
    fake.state.fail = 500;
    const error = await client(fake).listMessages("bep", "2026-12-09T00:00:00Z").then(() => new Error("expected a rejection"), (e: unknown) => e as Error);
    expect(error.message).toBe("Gateway GET /v1/messages failed: HTTP 500");
    expect(error.message).not.toContain(KEY);
  });

  it("times out a hanging request", async () => {
    const hanging = ((_: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;
    const c = createGatewayClient({ baseUrl: BASE, apiKey: KEY, fetch: hanging, timeoutMs: 20 });
    await expect(c.listThreads("bep")).rejects.toThrow("Gateway GET /v1/threads failed: timeout");
  });

  it("rejects an unexpected response shape", async () => {
    const c = createGatewayClient({ baseUrl: BASE, apiKey: KEY, fetch: (async () => new Response(JSON.stringify({ rows: [] }))) as typeof fetch });
    await expect(c.listThreads("bep")).rejects.toThrow(/unexpected shape/);
  });
});

const task = (id: string, thread: string, over: Partial<FakeTask> = {}): FakeTask => ({
  id, thread_id: thread, thread_name: thread, source: "zalo", kind: "task", text: `việc ${id}`, due_date: null, event_start: null, event_end: null, status: "open",
  snooze_until: null, done_by: null, calendar_event_id: null, created_at: "2026-12-10T01:00:00.000Z", updated_at: "2026-12-10T01:00:00.000Z", closed_at: null, ...over,
});

describe("gateway client: tasks", () => {
  const threads = [t("a", ["nang"]), t("b", ["bep-dm"])];

  it("creates a manual task without a thread, dedupes by fingerprint, and keeps it out of the tag filter", async () => {
    const fake = createFakeGateway(BASE, KEY, threads, []);
    const c = client(fake);
    const [first] = await c.createTasks([{ source: "manual", kind: "task", text: "gọi anh Bình", fingerprint: "manual-1", due_date: "2026-12-18" }]);
    expect(first?.created).toBe(true);
    expect(await c.createTasks([{ source: "manual", kind: "task", text: "gọi anh Bình", fingerprint: "manual-1" }])).toEqual([{ id: first?.id, created: false }]);
    await c.createTasks([{ thread_id: "a", kind: "task", text: "việc zalo", fingerprint: "manual-1" }]);
    const manual = await c.listTasks({ source: "manual" });
    expect(manual).toHaveLength(1);
    expect(manual[0]).toMatchObject({ thread_id: null, thread_name: null, source: "manual", text: "gọi anh Bình", due_date: "2026-12-18" });
    expect((await c.listTasks({ source: "zalo" })).map((x) => x.source)).toEqual(["zalo"]);
    expect((await c.listTasks({ tag: "nang" })).map((x) => x.text)).toEqual(["việc zalo"]);
    expect(fake.state.calls.some((call) => call.includes("source=manual"))).toBe(true);
  });

  it("parses a task whose thread_id is null, and rejects one without source", async () => {
    const manualTask = { ...task("1", "a", { source: "manual" }), thread_id: null, thread_name: null };
    const ok = createFakeGateway(BASE, KEY, threads, [], 2, [manualTask]);
    expect((await client(ok).listTasks())[0]?.thread_id).toBeNull();
    const { source: _source, ...old } = manualTask;
    void _source;
    const stale = createFakeGateway(BASE, KEY, threads, [], 2, [old as never]);
    await expect(client(stale).listTasks()).rejects.toThrow(/unexpected shape/);
  });

  it("lists tasks with filters through every page", async () => {
    const tasks = [task("1", "a"), task("2", "a", { status: "done" }), task("3", "b"), task("4", "a", { kind: "event", event_start: "2026-12-20T02:00:00.000Z" }), task("5", "a")];
    const fake = createFakeGateway(BASE, KEY, threads, [], 2, tasks);
    expect((await client(fake).listTasks({ status: "open", kind: "task" })).map((x) => x.id)).toEqual(["1", "3", "5"]);
    expect(fake.state.calls.filter((c) => c.startsWith("/v1/tasks"))).toHaveLength(2);
    expect(fake.state.calls[0]).toContain("status=open");
    expect(fake.state.calls[0]).toContain("kind=task");
    expect((await client(fake).listTasks({ tag: "bep-dm" })).map((x) => x.id)).toEqual(["3"]);
    expect((await client(fake).listTasks()).map((x) => x.id)).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("creates in batches of at most 100 and keeps the result order", async () => {
    const fake = createFakeGateway(BASE, KEY, threads, []);
    const items = Array.from({ length: 230 }, (_, i) => ({ thread_id: "a", kind: "task" as const, text: `việc ${i}`, fingerprint: `fp-${i}` }));
    const out = await client(fake).createTasks(items);
    expect(fake.state.postBatches).toEqual([100, 100, 30]);
    expect(out).toHaveLength(230);
    expect(out.every((row) => row.created)).toBe(true);
    expect(fake.state.tasks.map((x) => x.text)).toEqual(items.map((x) => x.text));
    // Gọi lại: trùng fingerprint ⇒ cùng id, created:false.
    const again = await client(fake).createTasks(items.slice(0, 3));
    expect(again.map((row) => row.created)).toEqual([false, false, false]);
    expect(again.map((row) => row.id)).toEqual(out.slice(0, 3).map((row) => row.id));
    expect(await client(fake).createTasks([])).toEqual([]);
  });

  it("sends the key and a JSON body, and PATCHes a task", async () => {
    const fake = createFakeGateway(BASE, KEY, threads, [], 2, [task("7", "a")]);
    const seen: { method?: string; auth?: string; type?: string; body?: unknown }[] = [];
    const spy = createGatewayClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        seen.push({ method: init?.method, auth: headers.authorization, type: headers["content-type"], body: init?.body });
        return fake.handle(new URL(String(input)), init);
      }) as typeof fetch,
    });
    const done = await spy.updateTask("7", { status: "done", done_by: "panda" });
    expect(done).toMatchObject({ id: "7", status: "done", done_by: "panda" });
    expect(seen[0]).toEqual({ method: "PATCH", auth: `Bearer ${KEY}`, type: "application/json", body: JSON.stringify({ status: "done", done_by: "panda" }) });
    const snoozed = await spy.updateTask("7", { status: "snoozed", snooze_until: "2026-12-14" });
    expect(snoozed).toMatchObject({ status: "snoozed", snooze_until: "2026-12-14", done_by: null });
  });

  it("reports HTTP failures with the status and without the key or the response body", async () => {
    const fake = createFakeGateway(BASE, KEY, threads, [], 2, [task("7", "a")]);
    const c = client(fake);
    const missing = await c.updateTask("999", { status: "done" }).then(() => null, (e: unknown) => e as GatewayError);
    expect(missing).toBeInstanceOf(GatewayError);
    expect(missing?.status).toBe(404);
    expect(missing?.message).toBe("Gateway PATCH /v1/tasks/:id failed: HTTP 404");
    fake.state.tasksFail = 403;
    for (const call of [() => c.listTasks(), () => c.createTasks([{ thread_id: "a", kind: "task", text: "x", fingerprint: "f" }]), () => c.updateTask("7", { status: "done" })]) {
      const error = await call().then(() => null, (e: unknown) => e as GatewayError);
      expect(error?.status).toBe(403);
      expect(error?.message).toContain("HTTP 403");
      expect(error?.message).not.toContain(KEY);
      expect(error?.message).not.toContain("boom");
    }
  });

  it("never builds a path from a malformed id", async () => {
    const fake = createFakeGateway(BASE, KEY, threads, []);
    for (const id of ["../threads", "1/2", "", "abc", "1".repeat(19)]) {
      await expect(client(fake).updateTask(id, { status: "done" })).rejects.toThrow(/malformed id/);
    }
    expect(fake.state.calls).toEqual([]);
  });

  it("rejects a create response that does not match the batch", async () => {
    const c = createGatewayClient({ baseUrl: BASE, apiKey: KEY, fetch: (async () => new Response(JSON.stringify({ data: [] }))) as typeof fetch });
    await expect(c.createTasks([{ thread_id: "a", kind: "task", text: "x", fingerprint: "f" }])).rejects.toThrow(/unexpected shape/);
  });
});

describe("gateway client: đọc từng thread, một trang luồng tin (spec 2026-12-17)", () => {
  it("listThreadMessages gửi until khi có (since gồm, until không gồm), không có thì bỏ", async () => {
    const messages = [m(1, "a", "2026-12-09T00:00:00Z"), m(2, "a", "2026-12-09T01:00:00Z"), m(3, "a", "2026-12-09T02:00:00Z")];
    const fake = createFakeGateway(BASE, KEY, [t("a", [])], messages);
    const got = await client(fake).listThreadMessages("a", "2026-12-09T00:00:00.000Z", "2026-12-09T02:00:00.000Z");
    expect(got.map((x) => x.msg_id)).toEqual(["1", "2"]);
    expect(fake.state.calls[0]).toContain("until=2026-12-09T02%3A00%3A00.000Z");
    await client(fake).listThreadMessages("a", "2026-12-09T00:00:00.000Z");
    expect(fake.state.calls.at(-1)).not.toContain("until=");
  });

  it("listThreadMessagesWithRaw gửi include=raw và trả raw", async () => {
    const fake = createFakeGateway(BASE, KEY, [t("a", [])], [{ ...m(1, "a", "2026-12-09T01:00:00Z"), raw: { mentions: [] } }]);
    const got = await client(fake).listThreadMessagesWithRaw("a", "2026-12-09T00:00:00.000Z", "2026-12-09T03:00:00.000Z");
    expect(got[0]?.raw).toEqual({ mentions: [] });
    expect(fake.state.calls[0]).toContain("include=raw");
  });

  it("messagePage đọc đúng MỘT trang không theo nhãn, kèm attachment và next_cursor; limit kẹp trong 1–500", async () => {
    const messages = [
      { ...m(1, "a", "2026-12-09T00:00:00Z"), type: "chat.photo", attachment: { href: "https://photo.zdn.vn/x.jpg" } },
      m(2, "b", "2026-12-09T01:00:00Z"),
      m(3, "a", "2026-12-09T02:00:00Z"),
    ];
    const fake = createFakeGateway(BASE, KEY, [t("a", ["bep"]), t("b", [])], messages, 2);
    const first = await client(fake).messagePage({ since: "2026-12-09T00:00:00.000Z", limit: 9999 });
    expect(first.data.map((x) => x.msg_id)).toEqual(["1", "2"]);
    expect(first.data[0]?.attachment).toEqual({ href: "https://photo.zdn.vn/x.jpg" });
    expect(first.data[1]?.attachment).toBeNull();
    expect(first.next_cursor).not.toBeNull();
    expect(fake.state.calls).toHaveLength(1);
    expect(fake.state.calls[0]).toContain("limit=500");
    expect(fake.state.calls[0]).not.toContain("tag=");
    const second = await client(fake).messagePage({ since: "2026-12-09T00:00:00.000Z", cursor: first.next_cursor!, limit: 2 });
    expect(second.data.map((x) => x.msg_id)).toEqual(["3"]);
    expect(second.next_cursor).toBeNull();
  });
});

describe("gateway client: outbox", () => {
  const draft = {
    id: "7", thread_id: "u1", thread_name: "Khách", thread_type: "user", text: "Dạ ok ạ", source: "llm", status: "draft",
    created_by: "bot", approved_by: null, approved_at: null, sent_at: null, error: null, created_at: "2026-12-17T01:00:00.000Z",
  };
  const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const stub = (handler: (url: URL, init: RequestInit) => Response) => {
    const calls: { url: URL; init: RequestInit }[] = [];
    const c = createGatewayClient({
      baseUrl: BASE, apiKey: KEY,
      fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push({ url, init: init ?? {} });
        return handler(url, init ?? {});
      }) as typeof fetch,
    });
    return { c, calls };
  };

  it("creates, lists, reads, edits and rejects drafts on the right routes", async () => {
    const { c, calls } = stub((url, init) => respond(url.pathname === "/v1/outbox" && init.method === "GET" ? { data: [draft] } : draft, init.method === "POST" && url.pathname === "/v1/outbox" ? 201 : 200));
    expect(await c.createDraft({ thread_id: "u1", text: "Dạ ok ạ", source: "llm" })).toEqual(draft);
    expect(await c.listDrafts({ status: "draft", thread_id: "u1", limit: 5 })).toEqual([draft]);
    await c.getDraft("7");
    await c.updateDraft("7", "Dạ mai ạ");
    await c.rejectDraft("7");
    expect(calls.map(({ url, init }) => `${init.method} ${url.pathname}${url.search}`)).toEqual([
      "POST /v1/outbox", "GET /v1/outbox?status=draft&thread_id=u1&limit=5", "GET /v1/outbox/7", "PATCH /v1/outbox/7", "POST /v1/outbox/7/reject",
    ]);
    expect(JSON.parse(String(calls[3]?.init.body))).toEqual({ text: "Dạ mai ạ" });
    expect(calls.every(({ init }) => (init.headers as Record<string, string>).authorization === `Bearer ${KEY}`)).toBe(true);
  });

  it("rejects a malformed draft id before calling the gateway", async () => {
    const { c, calls } = stub(() => respond(draft));
    await expect(c.getDraft("../tasks")).rejects.toThrow(/malformed id/);
    await expect(c.updateDraft("1/send", "x")).rejects.toThrow(/malformed id/);
    await expect(c.rejectDraft("")).rejects.toThrow(/malformed id/);
    await expect(c.sendDraft("abc")).rejects.toThrow(/malformed id/);
    expect(calls).toEqual([]);
  });

  it("sends with confirm: true and returns the sent draft", async () => {
    const { c, calls } = stub(() => respond({ ...draft, status: "sent" }));
    expect(await c.sendDraft("7")).toEqual({ status: "sent", draft: { ...draft, status: "sent" } });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ confirm: true });
  });

  it("returns send_disabled for 409 send_disabled, and throws other errors with status and code but no server message", async () => {
    expect(await stub(() => respond({ error: { code: "send_disabled", message: "off" } }, 409)).c.sendDraft("7")).toEqual({ status: "send_disabled" });
    for (const [status, code] of [[409, "invalid_state"], [409, "no_recent_incoming"], [429, "rate_limited"], [502, "send_failed"], [503, "zalo_unavailable"]] as const) {
      const error = await stub(() => respond({ error: { code, message: "Dạ e gửi anh ạ" } }, status)).c.sendDraft("7").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GatewayError);
      expect(error).toMatchObject({ status, code });
      expect((error as Error).message).not.toContain("Dạ e");
    }
    // Mã lạ hoặc thân không phải JSON: không có code, vẫn ném.
    await expect(stub(() => respond({ error: { code: "Chữ lạ <b>" } }, 409)).c.sendDraft("7")).rejects.toMatchObject({ status: 409, code: undefined });
    await expect(stub(() => new Response("not json", { status: 500 })).c.sendDraft("7")).rejects.toMatchObject({ status: 500, code: undefined });
  });
});
