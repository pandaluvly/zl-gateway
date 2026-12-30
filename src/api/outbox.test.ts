import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { Client, Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import { migrate } from "../db/migrate.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);

type Draft = {
  id: string; thread_id: string; thread_name: string | null; thread_type: string; text: string; source: string; status: string;
  created_by: string | null; approved_by: string | null; approved_at: string | null; sent_at: string | null; error: string | null; created_at: string;
};

describe.skipIf(!testDatabaseUrl)("API v1 outbox", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let connected: boolean;
  // bot: mọi thread + outbox; bep: nhãn bep + outbox; plain: mọi thread, KHÔNG có outbox.
  const keys: Record<"bot" | "bep" | "plain", string> = { bot: "", bep: "", plain: "" };

  const query = <Row extends object>(sql: string, params?: unknown[]) => database.pool.query<Row>(sql, params);
  const call = (method: "GET" | "POST" | "PATCH", url: string, key: string, payload?: object) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const create = async (thread = "g-bep", text = "Dạ e gửi anh ạ", key = keys.bot) => {
    const response = await call("POST", "/v1/outbox", key, { thread_id: thread, text, source: "llm" });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Draft>();
  };
  const stored = async (id: string) => (await query<{ status: string; text: string; approved_by: string | null; error: string | null }>("SELECT status,text,approved_by,error FROM outbox WHERE id=$1", [id])).rows[0];
  const send = (id: string, key = keys.bot, body: object = { confirm: true }) => call("POST", `/v1/outbox/${id}/send`, key, body);

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "outbox_api");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    for (const [id, type, name, tag] of [["g-bep", "group", "Bếp Đối tác", "bep"], ["g-nang", "group", "Nắng Event", null], ["u-khach", "user", "Khách", null]] as const) {
      await query("INSERT INTO threads (id,account_id,type,name) VALUES ($1,1,$2,$3)", [id, type, name]);
      if (tag) {
        await query("INSERT INTO tags (name) VALUES ($1) ON CONFLICT DO NOTHING", [tag]);
        await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
      }
    }
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canWriteTasks: true, canDraft: true })).key;
    keys.bep = (await createKey(database.pool, { name: "bep", all: false, tags: ["bep"], threadIds: [], canDraft: true })).key;
    keys.plain = (await createKey(database.pool, { name: "reader", all: true, tags: [], threadIds: [], canWriteTasks: true })).key;
    server = buildServer({
      pool: database.pool, encryptionKey, listenerStatus: () => "connected",
      zaloClient: () => connected ? client : null,
    });
    await server.ready();
  });

  beforeEach(async () => {
    // api_events.draft_id trỏ vào outbox: phải TRUNCATE cùng lượt.
    await query("TRUNCATE outbox, outbox_files, api_events, messages RESTART IDENTITY");
    for (const thread of ["g-bep", "g-nang", "u-khach"]) {
      await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ($1,$2,'u-khach',now() - interval '1 hour','hỏi','{}')", [`m-${thread}`, thread]);
    }
    client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    connected = true;
    vi.stubEnv("SEND_MODE", "approve");
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  afterAll(async () => {
    await server?.close();
    await database?.drop();
  });

  describe("permissions and scope", () => {
    it("answers 403 on every outbox route to a key without can_draft, even for a malformed request", async () => {
      const draft = await create();
      for (const [method, url, payload] of [
        ["POST", "/v1/outbox", { thread_id: "g-bep", text: "x", source: "llm" }], ["POST", "/v1/outbox", { nonsense: true }],
        ["GET", "/v1/outbox", undefined], ["GET", "/v1/outbox?limit=9999", undefined], ["GET", `/v1/outbox/${draft.id}`, undefined],
        ["PATCH", `/v1/outbox/${draft.id}`, { text: "y" }], ["POST", `/v1/outbox/${draft.id}/reject`, undefined],
        ["POST", `/v1/outbox/${draft.id}/send`, { confirm: true }], ["POST", `/v1/outbox/${draft.id}/send`, {}],
      ] as const) {
        const response = await call(method, url, keys.plain, payload);
        expect(response.statusCode, `${method} ${url}`).toBe(403);
        expect(response.json()).toEqual({ error: { code: "forbidden", message: "This key cannot use the outbox" } });
      }
      expect(await stored(draft.id)).toMatchObject({ status: "draft", text: "Dạ e gửi anh ạ" });
      expect(client.sent).toEqual([]);
    });

    it("answers 404 for a thread or draft outside the key's scope, exactly like a missing one", async () => {
      const outside = await create("g-nang");
      const missing = await call("POST", "/v1/outbox", keys.bep, { thread_id: "khong-co", text: "x", source: "llm" });
      const out = await call("POST", "/v1/outbox", keys.bep, { thread_id: "g-nang", text: "x", source: "llm" });
      expect([missing.statusCode, out.statusCode]).toEqual([404, 404]);
      expect(out.json()).toEqual(missing.json());
      for (const [method, url, payload] of [
        ["GET", `/v1/outbox/${outside.id}`, undefined], ["PATCH", `/v1/outbox/${outside.id}`, { text: "y" }],
        ["POST", `/v1/outbox/${outside.id}/reject`, undefined], ["POST", `/v1/outbox/${outside.id}/send`, { confirm: true }],
        ["GET", "/v1/outbox/999999", undefined], ["GET", "/v1/outbox/abc", undefined],
      ] as const) {
        const response = await call(method, url, keys.bep, payload);
        expect(response.statusCode, `${method} ${url}`).toBe(404);
        expect(response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
      }
      expect(await stored(outside.id)).toMatchObject({ status: "draft", text: "Dạ e gửi anh ạ" });
      expect(client.sent).toEqual([]);
      const listed = await call("GET", "/v1/outbox", keys.bep);
      expect(listed.json<{ data: Draft[] }>().data).toEqual([]);
    });
  });

  describe("drafts", () => {
    it("creates a trimmed draft with the key name, accepts blank text (a draft may carry only files), and rejects too long text", async () => {
      const draft = await create("u-khach", "  Ok anh  ");
      expect(draft).toMatchObject({ thread_id: "u-khach", thread_name: "Khách", thread_type: "user", text: "Ok anh", source: "llm", status: "draft", created_by: "bot", approved_by: null, sent_at: null, error: null });
      for (const payload of [
        { thread_id: "g-bep", text: "a".repeat(2001), source: "llm" }, { thread_id: "g-bep", text: "x", source: "auto_rule" },
        { thread_id: "g-bep", text: "x" }, { thread_id: "g-bep", text: "x", source: "llm", extra: 1 },
      ]) {
        expect((await call("POST", "/v1/outbox", keys.bot, payload)).statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400);
      }
      expect((await call("POST", "/v1/outbox", keys.bot, { thread_id: "g-bep", text: "a".repeat(2000), source: "manual" })).statusCode).toBe(201);
      for (const text of ["", "   "]) {
        const blank = await call("POST", "/v1/outbox", keys.bot, { thread_id: "g-bep", text, source: "llm" });
        expect(blank.statusCode, JSON.stringify(text)).toBe(201);
        expect(blank.json<Draft>()).toMatchObject({ text: "", files: [] });
      }
    });

    it("lists newest first with status, thread and limit filters", async () => {
      const first = await create("g-bep", "một");
      const second = await create("u-khach", "hai");
      const third = await create("g-bep", "ba");
      await call("POST", `/v1/outbox/${second.id}/reject`, keys.bot);
      const ids = async (url: string) => (await call("GET", url, keys.bot)).json<{ data: Draft[] }>().data.map((draft) => draft.id);
      expect(await ids("/v1/outbox")).toEqual([third.id, second.id, first.id]);
      expect(await ids("/v1/outbox?status=draft")).toEqual([third.id, first.id]);
      expect(await ids("/v1/outbox?thread_id=u-khach")).toEqual([second.id]);
      expect(await ids("/v1/outbox?limit=1")).toEqual([third.id]);
      expect((await call("GET", "/v1/outbox?status=lạ", keys.bot)).statusCode).toBe(400);
      expect((await call("GET", "/v1/outbox?nonsense=1", keys.bot)).statusCode).toBe(400);
      expect((await call("GET", `/v1/outbox/${first.id}`, keys.bot)).json<Draft>()).toMatchObject({ id: first.id, text: "một" });
    });

    it("edits only a draft (409 invalid_state otherwise) and trims the new text, blank included", async () => {
      const draft = await create();
      const edited = await call("PATCH", `/v1/outbox/${draft.id}`, keys.bot, { text: " Dạ mai e gửi ạ " });
      expect(edited.statusCode).toBe(200);
      expect(edited.json<Draft>()).toMatchObject({ text: "Dạ mai e gửi ạ", status: "draft" });
      const blank = await call("PATCH", `/v1/outbox/${draft.id}`, keys.bot, { text: "  " });
      expect(blank.statusCode).toBe(200);
      expect(blank.json<Draft>()).toMatchObject({ text: "" });
      expect((await call("PATCH", `/v1/outbox/${draft.id}`, keys.bot, {})).statusCode).toBe(400);
      await call("PATCH", `/v1/outbox/${draft.id}`, keys.bot, { text: " Dạ mai e gửi ạ " });
      await call("POST", `/v1/outbox/${draft.id}/reject`, keys.bot);
      const late = await call("PATCH", `/v1/outbox/${draft.id}`, keys.bot, { text: "muộn" });
      expect(late.statusCode).toBe(409);
      expect(late.json()).toMatchObject({ error: { code: "invalid_state" } });
      expect(await stored(draft.id)).toMatchObject({ text: "Dạ mai e gửi ạ", status: "rejected" });
    });

    it("rejects a draft once (409 on the second time)", async () => {
      const draft = await create();
      const first = await call("POST", `/v1/outbox/${draft.id}/reject`, keys.bot);
      expect(first.json<Draft>()).toMatchObject({ status: "rejected" });
      const again = await call("POST", `/v1/outbox/${draft.id}/reject`, keys.bot);
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ error: { code: "invalid_state" } });
    });
  });

  describe("send", () => {
    it.each([undefined, "off", "auto", "bậy"])("answers 409 send_disabled with SEND_MODE=%s, keeps the draft, and never calls Zalo", async (mode) => {
      vi.stubEnv("SEND_MODE", mode);
      const draft = await create();
      const response = await send(draft.id);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: "send_disabled" } });
      expect(await stored(draft.id)).toEqual({ status: "draft", text: "Dạ e gửi anh ạ", approved_by: null, error: null });
      expect(client.sent).toEqual([]);
      expect(client.calls).toEqual([]);
    });

    it("answers 400 without confirm: true before anything else, and never calls Zalo", async () => {
      const draft = await create();
      for (const body of [{}, { confirm: false }, { confirm: "true" }, { confirm: 1 }, { confirm: null }, { confirm: true, extra: 1 }]) {
        const response = await send(draft.id, keys.bot, body);
        expect(response.statusCode, JSON.stringify(body)).toBe(400);
      }
      const noBody = await server.inject({ method: "POST", url: `/v1/outbox/${draft.id}/send`, headers: { authorization: `Bearer ${keys.bot}` } });
      expect(noBody.statusCode).toBe(400);
      expect(await stored(draft.id)).toMatchObject({ status: "draft" });
      expect(client.sent).toEqual([]);
    });

    it("sends exactly once with the right arguments when SEND_MODE=approve, and records sent", async () => {
      const draft = await create("u-khach", "Dạ e cảm ơn chị ạ");
      const response = await send(draft.id);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json<Draft>()).toMatchObject({ id: draft.id, status: "sent", approved_by: "bot", error: null });
      expect(response.json<Draft>().sent_at).not.toBeNull();
      expect(client.sent).toEqual([{ text: "Dạ e cảm ơn chị ạ", threadId: "u-khach", kind: "user" }]);
      expect(client.calls).toEqual(["sendMessage:u-khach:user"]);

      const again = await send(draft.id);
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ error: { code: "invalid_state" } });
      expect(client.sent).toHaveLength(1);
    });

    it("answers 409 invalid_state for a rejected draft", async () => {
      const draft = await create();
      await call("POST", `/v1/outbox/${draft.id}/reject`, keys.bot);
      const response = await send(draft.id);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: "invalid_state" } });
      expect(client.sent).toEqual([]);
    });

    it("answers 409 no_recent_incoming when only the account itself wrote in the last 30 days", async () => {
      await query("DELETE FROM messages WHERE thread_id='g-bep'");
      await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,raw) VALUES ('self','g-bep','me',now(),'{}'),('old','g-bep','u-khach',now() - interval '31 days','{}')");
      const draft = await create();
      const response = await send(draft.id);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: "no_recent_incoming" } });
      expect(await stored(draft.id)).toMatchObject({ status: "draft", approved_by: null });
      expect(client.sent).toEqual([]);
    });

    it("answers 429 at 10 sent in 10 minutes and keeps the draft", async () => {
      await query("INSERT INTO outbox (thread_id,text,source,status,approved_at,sent_at) SELECT 'g-bep','x','llm','sent',now(),now() FROM generate_series(1,10)");
      const draft = await create();
      const response = await send(draft.id);
      expect(response.statusCode).toBe(429);
      expect(response.json()).toMatchObject({ error: { code: "rate_limited" } });
      expect(await stored(draft.id)).toMatchObject({ status: "draft" });
      expect(client.sent).toEqual([]);
    });

    it("answers 429 at 50 sent in 24 hours", async () => {
      await query("INSERT INTO outbox (thread_id,text,source,status,approved_at,sent_at) SELECT 'g-bep','x','llm','sent',now() - interval '2 hours',now() - interval '2 hours' FROM generate_series(1,50)");
      const draft = await create();
      const response = await send(draft.id);
      expect(response.statusCode).toBe(429);
      expect(client.sent).toEqual([]);
    });

    it("answers 503 zalo_unavailable when the listener is not connected, and keeps the draft", async () => {
      connected = false;
      const draft = await create();
      const response = await send(draft.id);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: "zalo_unavailable" } });
      expect(await stored(draft.id)).toMatchObject({ status: "draft" });
    });

    it("marks failed with a short code (no message text) when zca-js throws, answers 502, and does not retry", async () => {
      client.sendScript = async () => { throw Object.assign(new Error("Zalo says: Dạ e gửi anh ạ"), { code: 114 }); };
      const draft = await create();
      const response = await send(draft.id);
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ error: { code: "send_failed" }, item: { id: draft.id, status: "failed", error: "zalo_114" } });
      expect(await stored(draft.id)).toMatchObject({ status: "failed", error: "zalo_114", approved_by: "bot" });
      expect(client.sent).toHaveLength(1);
      expect((await send(draft.id)).statusCode).toBe(409);
      expect(client.sent).toHaveLength(1);
    });
  });

  it("migrations 0007 to 0018 keep keys and webhooks created before them working as before", async () => {
    const migrations = join(dirname(fileURLToPath(import.meta.url)), "../db/migrations");
    const before = await mkdtemp(join(tmpdir(), "zg-0006-"));
    const name = `outbox_backfill_${process.pid}_${Date.now()}`;
    const admin = new Client({ connectionString: testDatabaseUrl });
    await admin.connect();
    try {
      for (const file of await readdir(migrations)) if (file < "0007") await cp(join(migrations, file), join(before, file));
      await admin.query(`CREATE DATABASE ${name}`);
      const url = new URL(testDatabaseUrl ?? "");
      url.pathname = `/${name}`;
      await migrate(url.toString(), before);
      const pool = new Pool({ connectionString: url.toString(), max: 1 });
      try {
        await pool.query("INSERT INTO api_keys (name,key_hash,scope_all,can_write_tasks) VALUES ('writer','h1',true,true),('reader','h2',true,false)");
        await pool.query("INSERT INTO webhooks (key_id,url) SELECT id,'http://10.0.0.5/h' FROM api_keys WHERE name='writer'");
        await expect(migrate(url.toString(), migrations)).resolves.toEqual(["0007_outbox_api_task_read.sql", "0008_events.sql", "0009_outbox_files.sql", "0010_outbox_files_disk.sql", "0011_message_reactions.sql", "0012_outbox_kinds.sql", "0013_zalo_actions.sql", "0014_label_backups.sql", "0015_confirmations.sql", "0016_transcripts.sql", "0017_confirm_webhook.sql", "0018_missed_since.sql", "0019_action_files.sql", "0020_outbox_voice_video.sql", "0021_people_contact_name.sql"]);
        expect((await pool.query("SELECT name,can_read_tasks,can_write_tasks,can_draft,can_emit_events,can_read_events FROM api_keys ORDER BY name")).rows).toEqual([
          { name: "reader", can_read_tasks: false, can_write_tasks: false, can_draft: false, can_emit_events: false, can_read_events: false },
          { name: "writer", can_read_tasks: true, can_write_tasks: true, can_draft: false, can_emit_events: false, can_read_events: false },
        ]);
        // Webhook cũ chỉ nhận message.created như trước.
        expect((await pool.query("SELECT events FROM webhooks")).rows).toEqual([{ events: ["message.created"] }]);
      } finally {
        await pool.end();
      }
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.end();
      await rm(before, { recursive: true, force: true });
    }
  });
});
