import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { buildServer } from "./server.js";
import { createWebhookSecret, WebhookDispatcher, type Sender } from "./webhooks.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);

type Event = { id: string; type: string; thread_id: string | null; title: string; summary: string | null; msg_ids: string[]; draft_id: string | null; data: object };
type Page = { events: Event[]; next_after: string };

describe.skipIf(!testDatabaseUrl)("API v1 events", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let dispatcher: WebhookDispatcher;
  let clock = 1_000_000_000_000;
  const published: string[] = [];
  const send = vi.fn<Sender>();
  // emitter: mọi thread, phát; bepEmit: nhãn bep, phát; readAll: mọi thread, đọc; readBep: nhãn bep, đọc; plain: mọi thread, không quyền sự kiện.
  const keys = { emitter: "", bepEmit: "", readAll: "", readBep: "", plain: "" };

  const query = <Row extends object>(sql: string, params?: unknown[]) => database.pool.query<Row>(sql, params);
  const call = (method: "GET" | "POST", url: string, key: string, payload?: object) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const base = { type: "alert.urgent", source: "telegram-alert", severity: "urgent", title: "Khách hỏi gấp" } as const;
  const emit = async (payload: object, key = keys.emitter, status = 201) => {
    const response = await call("POST", "/v1/events", key, { ...base, ...payload });
    expect(response.statusCode, response.body).toBe(status);
    return response.json<{ id: string; created_at: string }>();
  };
  const list = async (url: string, key = keys.readAll) => {
    const response = await call("GET", url, key);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<Page>();
  };

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "events_api");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    for (const [id, type, tag] of [["g-bep", "group", "bep"], ["g-nang", "group", null], ["u-khach", "user", null]] as const) {
      await query("INSERT INTO threads (id,account_id,type,name) VALUES ($1,1,$2,$1)", [id, type]);
      if (tag) {
        await query("INSERT INTO tags (name) VALUES ($1) ON CONFLICT DO NOTHING", [tag]);
        await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
      }
    }
    const make = async (name: string, all: boolean, extra: object) =>
      (await createKey(database.pool, { name, all, tags: all ? [] : ["bep"], threadIds: [], ...extra })).key;
    keys.emitter = await make("telegram-alert", true, { canEmitEvents: true });
    keys.bepEmit = await make("bep-job", false, { canEmitEvents: true });
    keys.readAll = await make("hermes", true, { canReadEvents: true });
    keys.readBep = await make("bep-reader", false, { canReadEvents: true });
    keys.plain = await make("plain", true, { canWriteTasks: true, canDraft: true });
    dispatcher = new WebhookDispatcher(database.pool, encryptionKey, { send, sleep: async () => undefined, resolve: async () => [{ address: "10.9.9.9", family: 4 }] });
    server = buildServer({
      pool: database.pool, encryptionKey, listenerStatus: () => "connected", now: () => clock,
      publishEvent: (id) => { published.push(id); dispatcher.publishEvent(id); },
    });
    await server.ready();
  });

  beforeEach(async () => {
    await query("DELETE FROM webhooks");
    await query("TRUNCATE api_events, outbox, outbox_files RESTART IDENTITY");
    published.length = 0;
    send.mockReset().mockResolvedValue(200);
  });

  afterAll(async () => {
    dispatcher?.stop();
    await server?.close();
    await database?.drop();
  });

  describe("migration", () => {
    it("adds the two permissions off by default and gives old webhooks message.created only", async () => {
      await expect(query("SELECT can_emit_events, can_read_events FROM api_keys WHERE name='plain'")).resolves.toMatchObject({ rows: [{ can_emit_events: false, can_read_events: false }] });
      const secret = createWebhookSecret(encryptionKey);
      await query("INSERT INTO webhooks (key_id,url,secret_ciphertext,secret_iv,secret_tag) SELECT id,'http://10.0.0.5/h',$1,$2,$3 FROM api_keys WHERE name='plain'", [secret.ciphertext, secret.iv, secret.tag]);
      await expect(query("SELECT events FROM webhooks")).resolves.toMatchObject({ rows: [{ events: ["message.created"] }] });
    });

    it("rejects a bad severity or source in the table itself", async () => {
      await expect(query("INSERT INTO api_events (type,source,severity,title) VALUES ('alert.urgent','x','loud','t')")).rejects.toMatchObject({ code: "23514" });
      await expect(query("INSERT INTO api_events (type,source,severity,title) VALUES ('alert.urgent','Bad Source','info','t')")).rejects.toMatchObject({ code: "23514" });
    });
  });

  describe("permissions", () => {
    it("answers 403 before validation to a key without the right flag", async () => {
      for (const [method, url, key, payload] of [
        ["POST", "/v1/events", keys.plain, base], ["POST", "/v1/events", keys.plain, { nonsense: true }], ["POST", "/v1/events", keys.readAll, base],
        ["GET", "/v1/events", keys.plain, undefined], ["GET", "/v1/events?limit=9999", keys.plain, undefined], ["GET", "/v1/events/1", keys.plain, undefined],
        ["GET", "/v1/events", keys.emitter, undefined], ["GET", "/v1/events/1", keys.emitter, undefined],
      ] as const) {
        const response = await call(method, url, key, payload);
        expect(response.statusCode, `${method} ${url}`).toBe(403);
        expect(response.json()).toMatchObject({ error: { code: "forbidden" } });
      }
      expect((await query("SELECT 1 FROM api_events")).rows).toEqual([]);
    });

    it("lets only an events-read key subscribe a webhook to events other than message.created", async () => {
      const hook = (key: string, events?: string[]) => call("POST", "/v1/webhooks", key, { url: "http://10.0.0.5/hook", ...(events ? { events } : {}) });
      expect((await hook(keys.plain, ["reply.draft"])).statusCode).toBe(403);
      expect((await hook(keys.plain, ["message.created", "alert.urgent"])).statusCode).toBe(403);
      expect((await hook(keys.plain)).statusCode).toBe(201);
      expect((await hook(keys.plain, ["message.created"])).statusCode).toBe(201);
      expect((await hook(keys.readAll, ["reply.draft", "alert.urgent"])).statusCode).toBe(201);
      for (const events of [[], ["nope"], ["reply.draft", "reply.draft"]]) expect((await hook(keys.readAll, events)).statusCode, JSON.stringify(events)).toBe(400);
      const listed = (key: string) => call("GET", "/v1/webhooks", key).then((response) => response.json<{ data: { events: string[] }[] }>().data.map((row) => row.events));
      expect(await listed(keys.plain)).toEqual([["message.created"], ["message.created"]]);
      expect(await listed(keys.readAll)).toEqual([["reply.draft", "alert.urgent"]]);
    });
  });

  describe("POST /v1/events", () => {
    it("stores the event with the key and returns 201 {id, created_at}", async () => {
      const created = await emit({ thread_id: "g-bep", summary: "Tóm tắt", msg_ids: ["m1", "m2"], data: { n: 1 } });
      expect(Object.keys(created).sort()).toEqual(["created_at", "id"]);
      const row = (await query<{ key: string; thread_id: string; msg_ids: string[]; data: object }>(
        "SELECT k.name AS key, e.thread_id, e.msg_ids, e.data FROM api_events e JOIN api_keys k ON k.id = e.key_id WHERE e.id=$1", [created.id],
      )).rows[0];
      expect(row).toEqual({ key: "telegram-alert", thread_id: "g-bep", msg_ids: ["m1", "m2"], data: { n: 1 } });
      expect(published).toEqual([created.id]);
    });

    it.each([
      ["an unknown field", { extra: 1 }],
      ["message.created", { type: "message.created" }],
      ["an unknown type", { type: "alert.other" }],
      ["a bad source", { source: "Telegram Alert" }],
      ["a long source", { source: "a".repeat(41) }],
      ["a bad severity", { severity: "critical" }],
      ["an empty title", { title: "" }],
      ["a long title", { title: "a".repeat(201) }],
      ["a long summary", { summary: "a".repeat(4001) }],
      ["51 msg_ids", { msg_ids: Array.from({ length: 51 }, (_, index) => `m${index}`) }],
      ["data that is not an object", { data: [1, 2] }],
      ["data over 8 KB", { data: { blob: "a".repeat(8200) } }],
      ["a draft_id without thread_id", { draft_id: "1" }],
      ["a non-numeric draft_id", { thread_id: "g-bep", draft_id: "x" }],
    ])("answers 400 to %s", async (_name, payload) => {
      const response = await call("POST", "/v1/events", keys.emitter, { ...base, ...payload });
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "invalid_request" } });
    });

    it("accepts data just under 8 KB", async () => {
      await emit({ data: { blob: "a".repeat(8000) } });
    });

    it("answers 404 for a thread outside the key scope or missing, and for a draft of another thread", async () => {
      for (const thread of ["g-nang", "u-khach", "khong-co"]) {
        expect((await call("POST", "/v1/events", keys.bepEmit, { ...base, thread_id: thread })).statusCode, thread).toBe(404);
      }
      await emit({ thread_id: "g-bep" }, keys.bepEmit);
      const draft = (await query<{ id: string }>("INSERT INTO outbox (thread_id,text,source) VALUES ('g-nang','x','llm') RETURNING id::text AS id")).rows[0]?.id ?? "";
      expect((await call("POST", "/v1/events", keys.emitter, { ...base, type: "reply.draft", thread_id: "g-bep", draft_id: draft })).statusCode).toBe(404);
      expect((await call("POST", "/v1/events", keys.emitter, { ...base, type: "reply.draft", thread_id: "g-nang", draft_id: "999" })).statusCode).toBe(404);
      const created = await emit({ type: "reply.draft", thread_id: "g-nang", draft_id: draft });
      await expect(query("SELECT draft_id::text AS draft_id FROM api_events WHERE id=$1", [created.id])).resolves.toMatchObject({ rows: [{ draft_id: draft }] });
    });

    it("returns the existing event for a repeated (source, dedupe_key) with 200 and does not publish again", async () => {
      const first = await emit({ dedupe_key: "alert.urgent:g-bep:m1", thread_id: "g-bep" });
      const again = await emit({ dedupe_key: "alert.urgent:g-bep:m1", thread_id: "g-bep", title: "Khác" }, keys.emitter, 200);
      expect(again).toEqual(first);
      expect(published).toEqual([first.id]);
      // Nguồn khác, hoặc không có dedupe_key: sự kiện mới.
      const other = await emit({ dedupe_key: "alert.urgent:g-bep:m1", source: "telegram-bot" });
      await emit({});
      await emit({});
      expect(other.id).not.toBe(first.id);
      await expect(query("SELECT count(*)::int AS n FROM api_events")).resolves.toMatchObject({ rows: [{ n: 4 }] });
      // Key khác cùng source + dedupe_key: sự kiện riêng của nó, không nhận lại id của key kia.
      const fromOtherKey = await emit({ dedupe_key: "alert.urgent:g-bep:m1", thread_id: "g-bep" }, keys.bepEmit);
      expect(fromOtherKey.id).not.toBe(first.id);
    });

    it("removes events older than 30 days at most once an hour", async () => {
      clock += 2 * 60 * 60_000; // lần dọn trước (nếu có) đã quá 1 giờ
      const old = () => query("INSERT INTO api_events (type,source,severity,title,created_at) VALUES ('digest.morning','telegram-digest','info','cũ', now() - interval '31 days')");
      const recent = () => query("INSERT INTO api_events (type,source,severity,title,created_at) VALUES ('digest.morning','telegram-digest','info','mới', now() - interval '29 days')");
      const titles = async () => (await query<{ title: string }>("SELECT title FROM api_events ORDER BY id")).rows.map((row) => row.title);
      await old();
      await recent();
      await emit({ title: "a" });
      expect(await titles()).toEqual(["mới", "a"]);
      await old();
      clock += 59 * 60_000;
      await emit({ title: "b" });
      expect(await titles()).toEqual(["mới", "a", "cũ", "b"]);
      clock += 2 * 60_000;
      await emit({ title: "c" });
      expect(await titles()).toEqual(["mới", "a", "b", "c"]);
    });
  });

  describe("GET /v1/events", () => {
    const seed = async () => {
      const ids: Record<string, string> = {};
      for (const [name, payload] of [
        ["bep-urgent", { thread_id: "g-bep" }],
        ["nang-urgent", { thread_id: "g-nang" }],
        ["morning", { type: "digest.morning", severity: "info", source: "telegram-digest" }],
        ["bep-draft", { type: "reply.draft", severity: "info", thread_id: "g-bep" }],
        ["khach-waiting", { type: "alert.waiting", severity: "warn", thread_id: "u-khach" }],
      ] as const) ids[name] = (await emit(payload)).id;
      return ids;
    };

    it("pages oldest first with after and limit, and keeps next_after when nothing is new", async () => {
      const ids = await seed();
      const first = await list("/v1/events?limit=2");
      expect(first.events.map((event) => event.id)).toEqual([ids["bep-urgent"], ids["nang-urgent"]]);
      expect(first.next_after).toBe(ids["nang-urgent"]);
      const second = await list(`/v1/events?after=${first.next_after}&limit=2`);
      expect(second.events.map((event) => event.id)).toEqual([ids.morning, ids["bep-draft"]]);
      const third = await list(`/v1/events?after=${second.next_after}`);
      expect(third.events.map((event) => event.id)).toEqual([ids["khach-waiting"]]);
      expect(await list(`/v1/events?after=${third.next_after}`)).toEqual({ events: [], next_after: third.next_after });
      expect((await list("/v1/events")).events).toHaveLength(5);
      expect(first.events[0]).toEqual({
        id: ids["bep-urgent"], type: "alert.urgent", created_at: expect.any(String), source: "telegram-alert", severity: "urgent",
        thread_id: "g-bep", title: "Khách hỏi gấp", summary: null, msg_ids: [], draft_id: null, data: {},
      });
    });

    it("filters by types and rejects unknown types or bad parameters", async () => {
      const ids = await seed();
      expect((await list("/v1/events?types=reply.draft,digest.morning")).events.map((event) => event.id)).toEqual([ids.morning, ids["bep-draft"]]);
      expect((await list("/v1/events?types=alert.waiting")).events.map((event) => event.id)).toEqual([ids["khach-waiting"]]);
      for (const url of ["/v1/events?types=alert.nope", "/v1/events?types=message.created", "/v1/events?types=,", "/v1/events?limit=201", "/v1/events?limit=0", "/v1/events?after=-1", "/v1/events?after=abc", "/v1/events?since=1"]) {
        expect((await call("GET", url, keys.readAll)).statusCode, url).toBe(400);
      }
    });

    it("shows a narrow key only events of its threads, never thread-less ones; GET /:id follows the same rule", async () => {
      const ids = await seed();
      expect((await list("/v1/events", keys.readBep)).events.map((event) => event.id)).toEqual([ids["bep-urgent"], ids["bep-draft"]]);
      expect((await call("GET", `/v1/events/${ids["bep-urgent"]}`, keys.readBep)).json()).toMatchObject({ id: ids["bep-urgent"], thread_id: "g-bep" });
      for (const id of [ids["nang-urgent"], ids.morning, "999", "abc", "1".repeat(19)]) {
        const response = await call("GET", `/v1/events/${id}`, keys.readBep);
        expect(response.statusCode, id).toBe(404);
        expect(response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
      }
      expect((await call("GET", `/v1/events/${ids.morning}`, keys.readAll)).json()).toMatchObject({ type: "digest.morning", thread_id: null });
    });
  });

  it("pushes a new event to a subscribed webhook end to end, signed V2", async () => {
    const created = await call("POST", "/v1/webhooks", keys.readAll, { url: "http://10.0.0.5/hook", events: ["alert.urgent"] });
    const { secret } = created.json<{ secret: string }>();
    const event = await emit({ thread_id: "g-bep", summary: "Tóm tắt" });
    await emit({ thread_id: "g-bep", dedupe_key: "k" });
    await emit({ thread_id: "g-bep", dedupe_key: "k" }, keys.emitter, 200);
    await dispatcher.idle();
    expect(send).toHaveBeenCalledTimes(2);
    const [, body = "", headers = {}] = send.mock.calls[0] ?? [];
    expect(JSON.parse(body)).toMatchObject({ event_type: "alert.urgent", event: { id: event.id, thread_id: "g-bep", summary: "Tóm tắt" } });
    const timestamp = headers["X-Webhook-Timestamp"] ?? "";
    expect(headers["X-Webhook-Signature-V2"]).toBe(createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex"));
    expect(headers["X-Request-ID"]).toBe(`evt-${event.id}`);
  });
});
