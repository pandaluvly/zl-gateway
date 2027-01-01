import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey, revokeKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);

type Message = { msg_id: string; thread_id: string; raw?: unknown };
type Page = { data: Message[]; next_cursor: string | null; last_cursor: string | null };

describe.skipIf(!testDatabaseUrl)("API v1", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  const keys: Record<"bep" | "all" | "revoked" | "one", string> = { bep: "", all: "", revoked: "", one: "" };

  const query = <Row extends object>(sql: string, params?: unknown[]) => database.pool.query<Row>(sql, params);
  const get = (url: string, key: string = keys.bep) => server.inject({ method: "GET", url, headers: { authorization: `Bearer ${key}` } });
  const addMessage = (msgId: string, threadId: string, sender: string, ts: string, text: string) => query(
    "INSERT INTO messages (msg_id,thread_id,sender_uid,sender_name,ts,msg_type,text,raw) VALUES ($1,$2,$3,$3,$4,'webchat',$5,$6)",
    [msgId, threadId, sender, ts, text, { secretRaw: msgId }],
  );
  // access_log ghi sau khi đã trả lời, nên phải chờ.
  const logged = async (path: string, count = 1) => vi.waitFor(async () => {
    const result = await query<Record<string, unknown>>("SELECT * FROM access_log WHERE path=$1 ORDER BY id", [path]);
    expect(result.rows).toHaveLength(count);
    return result.rows;
  });

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "phase4_api");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    await query("INSERT INTO tags (name) VALUES ('bep'),('bep-noibo'),('gia-dinh')");
    for (const [id, name, tag, created] of [
      ["g-bep", "Bếp Đối tác", "bep", "2026-01-01T00:00:00.000001Z"],
      ["g-noibo", "Bếp Kế toán", "bep-noibo", "2026-01-01T00:00:00.000002Z"],
      ["g-family", "Gia đình", "gia-dinh", "2026-01-01T00:00:00.000003Z"],
    ]) {
      await query("INSERT INTO threads (id,account_id,type,name,member_count,created_at,last_message_at) VALUES ($1,1,'group',$2,2,$3,'2026-12-01T00:00:00Z')", [id, name, created]);
      await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
    }
    for (const uid of ["partner", "lurker", "mom"]) await query("INSERT INTO people (uid,display_name) VALUES ($1,$2)", [uid, `Tên ${uid}`]);
    await query("INSERT INTO members (thread_id,uid,role) VALUES ('g-bep','lurker','admin'),('g-family','mom','member')");
    await query("INSERT INTO people_aliases (uid,alias,note) VALUES ('partner','Anh Đức quán Phở','CRM 12')");
    await addMessage("w-bep", "g-bep", "partner", "2026-11-01T00:00:00Z", "Công việc tuần này");
    await addMessage("w-family", "g-family", "mom", "2026-11-01T00:00:01Z", "Công việc ở nhà");

    keys.bep = (await createKey(database.pool, { name: "bep", all: false, tags: ["bep", "bep-noibo"], threadIds: [] })).key;
    keys.all = (await createKey(database.pool, { name: "minh", all: true, tags: [], threadIds: [] })).key;
    keys.one = (await createKey(database.pool, { name: "one", all: false, tags: [], threadIds: ["g-family"] })).key;
    keys.revoked = (await createKey(database.pool, { name: "old", all: true, tags: [], threadIds: [] })).key;
    await revokeKey(database.pool, "old");

    server = buildServer({ pool: database.pool, encryptionKey, listenerStatus: () => "need_qr" });
    await server.ready();
  });

  beforeEach(async () => { await query("TRUNCATE access_log"); });

  afterAll(async () => {
    await server?.close();
    await database?.drop();
  });

  it("stores only the sha256 of a key", async () => {
    expect(keys.bep).toMatch(/^zg_[A-Za-z0-9_-]{43}$/);
    const stored = await query<{ row: string }>("SELECT row_to_json(api_keys)::text AS row FROM api_keys WHERE name='bep'");
    expect(stored.rows[0]?.row).not.toContain(keys.bep.slice(3));
    expect(stored.rows[0]?.row).toMatch(/"key_hash":"[0-9a-f]{64}"/);
  });

  it("rejects a missing, unknown, or revoked key with 401 and logs it without a key id", async () => {
    for (const headers of [{}, { authorization: "Bearer zg_nope" }, { authorization: `Bearer zg_${"a".repeat(43)}` }, { authorization: `Bearer ${keys.revoked}` }]) {
      const response = await server.inject({ method: "GET", url: "/v1/threads", headers });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: { code: "unauthorized", message: "Missing or invalid API key" } });
    }
    const rows = await logged("/v1/threads", 4);
    expect(rows.every((row) => row.key_id === null && row.status === 401 && row.method === "GET" && row.ip === "127.0.0.1")).toBe(true);
  });

  it("updates last_used_at at most once a minute", async () => {
    const used = async () => (await query<{ at: string }>("SELECT last_used_at::text AS at FROM api_keys WHERE name='bep'")).rows[0]?.at;
    await query("UPDATE api_keys SET last_used_at=now() - interval '2 minutes' WHERE name='bep'");
    const old = await used();
    await get("/v1/threads");
    const first = await used();
    expect(first).not.toBe(old);
    await get("/v1/threads");
    expect(await used()).toBe(first);
  });

  it("lists only threads in scope, filtered by tag, type and accent-insensitive name", async () => {
    const ids = async (url: string, key?: string) => (await get(url, key)).json<{ data: { id: string }[] }>().data.map((thread) => thread.id);
    expect(await ids("/v1/threads")).toEqual(["g-bep", "g-noibo"]);
    expect(await ids("/v1/threads", keys.all)).toEqual(["g-bep", "g-noibo", "g-family"]);
    expect(await ids("/v1/threads", keys.one)).toEqual(["g-family"]);
    expect(await ids("/v1/threads?tag=gia-dinh")).toEqual([]);
    expect(await ids("/v1/threads?q=ke%20toan")).toEqual(["g-noibo"]);
    expect(await ids("/v1/threads?q=%25")).toEqual([]);
    expect(await ids("/v1/threads?type=user")).toEqual([]);

    const first = (await get("/v1/threads?limit=1")).json<{ data: object[]; next_cursor: string }>();
    expect(first.data).toEqual([{ id: "g-bep", type: "group", name: "Bếp Đối tác", tags: ["bep"], member_count: 2, last_message_at: "2026-12-01T00:00:00.000Z" }]);
    const second = (await get(`/v1/threads?limit=1&cursor=${first.next_cursor}`)).json<{ data: { id: string }[]; next_cursor: null }>();
    expect(second.data.map((thread) => thread.id)).toEqual(["g-noibo"]);
    expect(second.next_cursor).toBeNull();
  });

  it("answers 404 for an out-of-scope thread exactly as for a missing one, and logs it", async () => {
    for (const suffix of ["", "/messages"]) {
      const hidden = await get(`/v1/threads/g-family${suffix}`);
      const missing = await get(`/v1/threads/g-none${suffix}`);
      expect(hidden.statusCode).toBe(404);
      expect(hidden.body).toBe(missing.body);
    }
    const [row] = await logged("/v1/threads/g-family");
    expect(row).toMatchObject({ status: 404, thread_id: "g-family", method: "GET", rows_returned: null });
    expect(row?.key_id).not.toBeNull();
  });

  it("returns members and tags for a thread in scope", async () => {
    const response = await get("/v1/threads/g-bep");
    expect(response.json()).toMatchObject({ id: "g-bep", tags: ["bep"], members: [{ uid: "lurker", name: "Tên lurker", role: "admin", left_at: null }] });
  });

  it("searches without accents, only inside the scope", async () => {
    const found = async (url: string, key?: string) => (await get(url, key)).json<{ data: Message[] }>().data.map((message) => message.msg_id);
    expect(await found("/v1/search?q=cong%20viec")).toEqual(["w-bep"]);
    expect(await found("/v1/search?q=cong%20viec", keys.all)).toEqual(["w-family", "w-bep"]);
    expect(await found("/v1/search?q=cong%20viec&thread=g-family")).toEqual([]);
    expect(await found("/v1/search?q=cong%20viec&tag=gia-dinh")).toEqual([]);
    expect(await found("/v1/search?q=cong%20viec&sender=mom", keys.all)).toEqual(["w-family"]);
    expect(await found("/v1/search?q=cong%20viec&to=2026-11-01T00:00:01Z", keys.all)).toEqual(["w-bep"]);
    expect(await found("/v1/search?q=cong%20viec&from=2026-11-01T07:00:01%2B07:00", keys.all)).toEqual(["w-family"]);
  });

  it.each([
    "/v1/search", "/v1/search?q=a", `/v1/search?q=${"a".repeat(201)}`, "/v1/search?q=ab&limit=101", "/v1/threads?limit=201",
    "/v1/threads/g-bep/messages?limit=501", "/v1/threads?tags=bep", "/v1/messages?since=yesterday", "/v1/messages?cursor=abc", "/v1/search?q=a%00b",
  ])("answers 400 for %s", async (url) => {
    const response = await get(url);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty("error.code");
  });

  it("returns raw only to a scope_all key that asks for it", async () => {
    for (const path of ["/v1/messages?", "/v1/threads/g-bep/messages?", "/v1/search?q=cong%20viec&"]) {
      const limited = (await get(`${path}include=raw`)).json<Page>().data;
      expect(limited.length).toBeGreaterThan(0);
      expect(limited.every((message) => !("raw" in message))).toBe(true);
      expect((await get(path, keys.all)).json<Page>().data.every((message) => !("raw" in message))).toBe(true);
      expect((await get(`${path}include=raw`, keys.all)).json<Page>().data[0]?.raw).toBeDefined();
    }
    const [message] = (await get("/v1/messages")).json<Page>().data;
    expect(Object.keys(message ?? {}).sort()).toEqual(["attachment", "file", "location", "mentions", "msg_id", "poll", "quote", "reactions", "recalled_at", "sender_name", "sender_uid", "text", "thread_id", "transcript", "ts", "type"]);
  });

  it("filters /v1/messages by sender inside the key scope, with the cursor unchanged", async () => {
    // uid số, vì `sender` chỉ nhận 1–30 chữ số; dọn cuối test để không lệch các test khác.
    const uid = "900000000001";
    try {
      await addMessage("s-bep-1", "g-bep", uid, "2026-11-02T00:00:00Z", "sender-test một");
      await addMessage("s-bep-2", "g-bep", uid, "2026-11-02T00:00:02Z", "sender-test hai");
      await addMessage("s-bep-x", "g-bep", "900000000002", "2026-11-02T00:00:01Z", "sender-test người khác");
      await addMessage("s-family", "g-family", uid, "2026-11-02T00:00:03Z", "sender-test ở nhà");
      const ids = async (url: string, key?: string) => (await (await get(url, key)).json<Page>()).data.map((message) => message.msg_id);
      // Key bep không thấy tin ở g-family dù cùng người gửi.
      expect(await ids(`/v1/messages?sender=${uid}`)).toEqual(["s-bep-1", "s-bep-2"]);
      expect(await ids(`/v1/messages?sender=${uid}`, keys.all)).toEqual(["s-bep-1", "s-bep-2", "s-family"]);
      expect(await ids(`/v1/messages?sender=${uid}&tag=bep`, keys.all)).toEqual(["s-bep-1", "s-bep-2"]);
      expect(await ids(`/v1/messages?sender=${uid}&since=2026-11-02T00:00:01Z`, keys.all)).toEqual(["s-bep-2", "s-family"]);
      expect(await ids("/v1/messages?sender=900000000099", keys.all)).toEqual([]);
      // Cursor vẫn chạy khi lọc sender.
      const first = await (await get(`/v1/messages?sender=${uid}&limit=1`, keys.all)).json<Page>();
      expect(first.data.map((message) => message.msg_id)).toEqual(["s-bep-1"]);
      expect(first.next_cursor).not.toBeNull();
      expect(await ids(`/v1/messages?sender=${uid}&limit=1&cursor=${first.next_cursor}`, keys.all)).toEqual(["s-bep-2"]);
      // Sai dạng: chữ, rỗng, quá 30 số.
      for (const sender of ["partner", "", "1".repeat(31), "12 34"]) {
        expect((await get(`/v1/messages?sender=${encodeURIComponent(sender)}`, keys.all)).statusCode, sender).toBe(400);
      }
      // /threads/:id/messages không nhận sender.
      expect((await get(`/v1/threads/g-bep/messages?sender=${uid}`)).statusCode).toBe(400);
    } finally {
      await query("DELETE FROM messages WHERE msg_id LIKE 's-%'");
    }
  });

  it("pages through 250 messages without gaps or duplicates and resumes from the last cursor", async () => {
    // Cứ 5 tin chung một mốc thời gian để ranh giới trang rơi vào giữa nhóm trùng ts.
    for (let index = 0; index < 250; index += 1) {
      const thread = ["g-bep", "g-noibo", "g-family"][index % 3] ?? "";
      await addMessage(`p-${index}`, thread, "partner", new Date(Date.UTC(2027, 0, 1, 0, 0, Math.floor(index / 5))).toISOString(), `page ${index}`);
    }
    const seen: string[] = [];
    let cursor = "";
    let last = "";
    for (let pages = 0; pages < 100; pages += 1) {
      const page = (await get(`/v1/messages?since=2027-01-01T00:00:00Z&limit=7${cursor ? `&cursor=${cursor}` : ""}`)).json<Page>();
      seen.push(...page.data.map((message) => message.msg_id));
      last = page.last_cursor ?? "";
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    const expected = Array.from({ length: 250 }, (_, index) => index).filter((index) => index % 3 !== 2).map((index) => `p-${index}`);
    expect(seen).toEqual(expected);

    await addMessage("p-new", "g-bep", "partner", "2027-02-01T00:00:00Z", "new");
    const resumed = (await get(`/v1/messages?cursor=${last}`)).json<Page>();
    expect(resumed.data.map((message) => message.msg_id)).toEqual(["p-new"]);

    const thread = (await get("/v1/threads/g-noibo/messages?since=2027-01-01T00:00:00Z&until=2027-01-01T00:00:02Z&limit=500")).json<Page>();
    expect(thread.data.map((message) => message.msg_id)).toEqual(["p-1", "p-4", "p-7"]);
  });

  it("reads newest first with order=desc, pages back to the oldest and stays in scope", async () => {
    // Dữ liệu của test ngay trên: 250 tin, cứ 5 tin chung một mốc.
    const list = async (url: string) => (await get(url)).json<Page>();
    const seen: string[] = [];
    let cursor = "";
    for (let pages = 0; pages < 100; pages += 1) {
      const page = await list(`/v1/messages?since=2027-01-01T00:00:00Z&order=desc&limit=7${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.data.map((message) => message.msg_id));
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    const all = (await list("/v1/messages?since=2027-01-01T00:00:00Z&limit=500")).data.map((message) => message.msg_id);
    expect(seen).toEqual([...all].reverse());
    expect(seen[0]).toBe("p-new");

    const thread = await list("/v1/threads/g-noibo/messages?order=desc&limit=2&until=2027-01-01T00:00:02Z&since=2027-01-01T00:00:00Z");
    expect(thread.data.map((message) => message.msg_id)).toEqual(["p-7", "p-4"]);
    expect((await get("/v1/messages?order=moi")).statusCode).toBe(400);
  });

  it("shows only people present in scope, with aliases and without global activity times", async () => {
    const uids = async (url: string, key?: string) => (await get(url, key)).json<{ data: { uid: string }[] }>().data.map((person) => person.uid);
    expect(await uids("/v1/people")).toEqual(["lurker", "partner"]);
    expect(await uids("/v1/people", keys.all)).toEqual(["lurker", "mom", "partner"]);
    // Bạn bè chưa có chat hay nhóm chung: chỉ key thấy tất cả mới thấy.
    await query("INSERT INTO people (uid,display_name) VALUES ('ban-xa','Bạn Xa')");
    expect(await uids("/v1/people?q=ban%20xa", keys.all)).toEqual(["ban-xa"]);
    expect(await uids("/v1/people?q=ban%20xa")).toEqual([]);
    expect((await get("/v1/people/ban-xa")).statusCode).toBe(404);
    await query("DELETE FROM people WHERE uid = 'ban-xa'");
    expect(await uids("/v1/people?q=duc%20quan%20pho")).toEqual(["partner"]);
    expect(await uids("/v1/people?q=mom")).toEqual([]);
    const first = (await get("/v1/people?limit=1")).json<{ next_cursor: string }>();
    expect(await uids(`/v1/people?limit=1&cursor=${first.next_cursor}`)).toEqual(["partner"]);

    expect((await get("/v1/people/partner")).json()).toEqual({ uid: "partner", display_name: "Tên partner", zalo_name: null, aliases: [{ alias: "Anh Đức quán Phở", note: "CRM 12" }] });
    const hidden = await get("/v1/people/mom");
    expect(hidden.statusCode).toBe(404);
    expect(hidden.body).toBe((await get("/v1/people/nobody")).body);
  });

  it("shows and finds the name the owner saved only for a key that sees everything", async () => {
    await query("UPDATE people SET zalo_name = display_name, contact_name = 'Chú Ba chủ nhà' WHERE uid = 'lurker'");
    try {
      const found = async (q: string, key?: string) => (await get(`/v1/people?q=${encodeURIComponent(q)}`, key)).json<{ data: { uid: string; display_name: string; zalo_name: string }[] }>().data.map((person) => [person.uid, person.display_name, person.zalo_name]);
      const member = async (key?: string) => (await get("/v1/threads/g-bep", key)).json<{ members: { uid: string; name: string }[] }>().members.map(({ name }) => name);
      const all = [["lurker", "Chú Ba chủ nhà", "Tên lurker"]];
      expect(await found("chu ba", keys.all)).toEqual(all);
      expect(await found("ten lurker", keys.all)).toEqual(all);
      expect(await member(keys.all)).toEqual(["Chú Ba chủ nhà"]);
      expect(await found("chu ba")).toEqual([]);
      expect(await found("ten lurker")).toEqual([["lurker", "Tên lurker", "Tên lurker"]]);
      expect(await member()).toEqual(["Tên lurker"]);
      expect((await get("/v1/people/lurker")).body).not.toContain("chủ nhà");
    } finally {
      await query("UPDATE people SET zalo_name = null, contact_name = null WHERE uid = 'lurker'");
    }
  });

  it("never writes a query string to access_log, however the path is spelled", async () => {
    await get("/v1/search?q=tuyetmat");
    await get("/v1/search%3Fq=tuyetmat");
    await get("/v1/nothing?q=tuyetmat");
    await get("/%761/threads?q=tuyetmat");
    await get("/v1/threads/%zz?q=tuyetmat");
    await get(`/v1/threads/${"a".repeat(200)}?q=tuyetmat`);
    await get("/v1/threads/%00?q=tuyetmat");
    await get("/healthz");
    // Chờ đúng các dòng của test này: dòng ghi trễ của test trước có thể lọt vào sau TRUNCATE nên không đếm tổng.
    const expected = ["/v1/search", "/v1/search", "/v1/nothing", "/%761/threads", "/v1/threads/%zz", `/v1/threads/${"a".repeat(200)}`.slice(0, 200), "/v1/threads/%00"].sort();
    const rows = await vi.waitFor(async () => {
      const result = await query<{ path: string; row: string }>("SELECT path, row_to_json(access_log)::text AS row FROM access_log");
      expect(result.rows.map((row) => row.path).filter((path) => expected.includes(path)).sort()).toEqual(expected);
      return result;
    });
    expect(rows.rows.map((row) => row.path)).not.toContain("/healthz");
    expect(rows.rows.filter((row) => /tuyetmat|\?/.test(row.row))).toEqual([]);
    const [search] = await logged("/v1/search", 2);
    expect(search).toMatchObject({ status: 200, rows_returned: 0 });
  });

  it("keeps serving when access_log cannot be written", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = { query: (sql: string, params?: unknown[]) => sql.startsWith("INSERT INTO access_log") ? Promise.reject(new Error("disk full")) : database.pool.query(sql, params) };
    const broken = buildServer({ pool: pool as never, encryptionKey, listenerStatus: () => "connected" });
    const response = await broken.inject({ method: "GET", url: "/v1/threads", headers: { authorization: `Bearer ${keys.bep}` } });
    expect(response.statusCode).toBe(200);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not write access log")));
    warn.mockRestore();
    await broken.close();
  });

  it.each(["http://127.0.0.1", "http://169.254.169.254", "http://8.8.8.8"])("refuses to register a webhook for %s", async (url) => {
    const response = await server.inject({ method: "POST", url: "/v1/webhooks", headers: { authorization: `Bearer ${keys.bep}` }, payload: { url } });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "invalid_webhook_url" } });
    expect((await query("SELECT 1 FROM webhooks")).rows).toEqual([]);
  });

  it("creates a webhook with a one-time secret and lets only its own key list or delete it", async () => {
    const authorization = { authorization: `Bearer ${keys.bep}` };
    for (const payload of [{ url: "http://10.0.0.5/h", thread_filter: { tag: ["bep"] } }, { url: "http://10.0.0.5/h", thread_filter: { tags: [] } }, {}]) {
      expect((await server.inject({ method: "POST", url: "/v1/webhooks", headers: authorization, payload })).statusCode).toBe(400);
    }
    const created = await server.inject({ method: "POST", url: "/v1/webhooks", headers: authorization, payload: { url: "http://10.0.0.5/hook", thread_filter: { tags: ["bep"] } } });
    expect(created.statusCode).toBe(201);
    const { id, secret } = created.json<{ id: string; secret: string }>();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await query<{ secret_ciphertext: Buffer }>("SELECT secret_ciphertext FROM webhooks WHERE id=$1", [id]);
    expect(stored.rows[0]?.secret_ciphertext.toString("utf8")).not.toContain(secret);

    const listed = await get("/v1/webhooks");
    expect(listed.json()).toMatchObject({ data: [{ id, url: "http://10.0.0.5/hook", thread_filter: { tags: ["bep"] }, active: true }] });
    expect(listed.body).not.toContain("secret");
    expect((await get("/v1/webhooks", keys.all)).json()).toEqual({ data: [] });

    const remove = (key: string, target = id) => server.inject({ method: "DELETE", url: `/v1/webhooks/${target}`, headers: { authorization: `Bearer ${key}` } });
    expect((await remove(keys.all)).statusCode).toBe(404);
    expect((await remove(keys.bep, "abc")).statusCode).toBe(404);
    expect((await remove(keys.bep)).statusCode).toBe(204);
    expect((await remove(keys.bep)).statusCode).toBe(404);
  });

  it("serves healthz without a key and exposes nothing else", async () => {
    const response = await server.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ listener: "need_qr", last_message_at: "2026-12-01T00:00:00.000Z", db: "ok" });
  });
});

describe("API without a database", () => {
  const refused = () => Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
  const build = () => buildServer({ pool: { query: refused } as never, encryptionKey, listenerStatus: () => "db_down" });

  it("reports db down with 503, and answers v1 with 503", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const server = build();
    const health = await server.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(503);
    expect(health.json()).toEqual({ listener: "db_down", last_message_at: null, db: "down" });
    const threads = await server.inject({ method: "GET", url: "/v1/threads", headers: { authorization: `Bearer zg_${"a".repeat(43)}` } });
    expect(threads.statusCode).toBe(503);
    expect(threads.json()).toMatchObject({ error: { code: "unavailable" } });
    await server.close();
    quiet.mockRestore();
  });
});
