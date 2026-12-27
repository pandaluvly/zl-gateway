// Chữ nghe được từ tin thoại (spec 2026-12-27 tin thoại thành chữ).
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKey, grantKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)("API v1 voice transcripts", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  const keys = { stt: "", all: "", narrow: "" };
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const call = (method: "GET" | "PUT", url: string, key = keys.stt, payload?: object) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const put = (id: string, payload: object, key = keys.stt) => call("PUT", `/v1/messages/${id}/transcript`, key, payload);
  const pending = async () => (await call("GET", "/v1/transcripts/pending")).json<{ data: { msg_id: string }[] }>().data.map((row) => row.msg_id);
  const found = async (q: string, key = keys.all) => (await call("GET", `/v1/search?q=${encodeURIComponent(q)}`, key)).json<{ data: { msg_id: string; text: string | null; transcript: string | null }[] }>().data;
  const row = async (id: string) => (await query("SELECT status, text, error, attempts FROM message_transcripts WHERE msg_id = $1", [id])).rows[0] as unknown;

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "transcripts");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('1')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('11',1,'user','Chị Lan'), ('12',1,'user','Anh Ba')");
    keys.stt = (await createKey(database.pool, { name: "stt", all: true, tags: [], threadIds: [], canTranscribe: true })).key;
    keys.all = (await createKey(database.pool, { name: "all", all: true, tags: [], threadIds: [] })).key;
    keys.narrow = (await createKey(database.pool, { name: "narrow", all: false, tags: [], threadIds: ["12"] })).key;
    server = buildServer({ pool: database.pool, encryptionKey: Buffer.alloc(32, 7), listenerStatus: () => "connected" });
    await server.ready();
  });
  beforeEach(async () => {
    await query("TRUNCATE messages, message_transcripts RESTART IDENTITY CASCADE");
    await query(`INSERT INTO messages (msg_id,thread_id,sender_uid,ts,msg_type,text,raw,recalled_at) VALUES
      ('101','11','11',now() - interval '2 hours','chat.voice',NULL,'{}',NULL), ('102','11','11',now() - interval '1 hour','chat.voice',NULL,'{}',NULL),
      ('103','11','11',now() - interval '8 days','chat.voice',NULL,'{}',NULL), ('104','11','11',now(),'chat.voice',NULL,'{}',now()), ('105','11','11',now(),'webchat','chào','{}',NULL)`);
  });
  afterAll(async () => { await server?.close(); await database?.drop(); });

  it("lists recent voice messages that still need hearing, newest first", async () => {
    expect(await pending()).toEqual(["102", "101"]);
    expect((await put("102", { text: "xin chào" })).statusCode).toBe(204);
    expect(await pending()).toEqual(["101"]);
    expect((await put("101", { error: "download_failed" })).statusCode).toBe(204);
    expect(await pending()).toEqual([]);
    const wait = () => query("UPDATE message_transcripts SET updated_at = now() - interval '11 minutes'");
    await wait();
    expect(await pending()).toEqual(["101"]);
    for (let i = 0; i < 2; i += 1) await put("101", { error: "transcribe_failed" });
    await wait();
    expect(await pending()).toEqual([]);
    expect(await row("101")).toEqual({ status: "failed", text: null, error: "transcribe_failed", attempts: 3 });
  });

  it("tells how long each voice message is, when Zalo says so", async () => {
    await query("UPDATE messages SET attachment = $1 WHERE msg_id = '102'", [{ href: "https://f21-zpc.zdn.vn/a.aac", params: JSON.stringify({ duration: 12_300 }) }]);
    expect((await call("GET", "/v1/transcripts/pending")).json()).toEqual({ data: [{ msg_id: "102", duration: 12 }, { msg_id: "101", duration: null }] });
  });

  it("shows and finds what was heard, apart from typed text, within the key's scope", async () => {
    await put("102", { text: "Tối nay gửi báo giá nha" });
    const [hit] = await found("bao gia");
    expect(hit).toMatchObject({ msg_id: "102", text: null, transcript: "Tối nay gửi báo giá nha" });
    expect(await found("bao gia", keys.narrow)).toEqual([]);
    const listed = (await call("GET", "/v1/threads/11/messages", keys.all)).json<{ data: { msg_id: string; transcript: string | null }[] }>().data;
    expect(listed.find((item) => item.msg_id === "105")).toMatchObject({ text: "chào", transcript: null });
    await query("UPDATE messages SET recalled_at = now() WHERE msg_id = '102'");
    expect(await found("bao gia")).toEqual([]);
    expect((await call("GET", "/v1/messages", keys.all)).body).not.toContain("báo giá");
  });

  it("keeps heard text when a late failure arrives, and keeps silence apart from not heard", async () => {
    await put("101", { error: "download_failed" });
    await put("101", { text: "nghe rồi\u0000" });
    await put("101", { error: "worker_crashed" });
    expect(await row("101")).toMatchObject({ status: "done", text: "nghe rồi", error: null });
    await put("102", { text: "" });
    expect(await row("102")).toMatchObject({ status: "done", text: "" });
    expect(await pending()).toEqual([]);
  });

  it("refuses other keys, other messages and odd bodies", async () => {
    for (const key of [keys.all, keys.narrow]) {
      expect((await put("101", { text: "x" }, key)).statusCode).toBe(403);
      expect((await call("GET", "/v1/transcripts/pending", key)).statusCode).toBe(403);
    }
    for (const id of ["104", "105", "999", "abc"]) expect((await put(id, { text: "x" })).statusCode, id).toBe(404);
    for (const body of [{}, { text: "x", error: "y" }, { error: "Có chữ" }, { text: "x".repeat(20_001) }, { text: "x", more: 1 }]) expect((await put("101", body)).statusCode).toBe(400);
    expect((await query("SELECT 1 FROM message_transcripts")).rows).toEqual([]);
  });

  it("gives the permission only to all-scope keys", async () => {
    await expect(createKey(database.pool, { name: "bad", all: false, tags: ["x"], threadIds: [], canTranscribe: true })).rejects.toThrow("--all");
    await expect(grantKey(database.pool, "narrow", { canTranscribe: true })).rejects.toThrow("phạm vi tất cả");
    await grantKey(database.pool, "all", { canTranscribe: true });
    expect((await call("GET", "/v1/transcripts/pending", keys.all)).statusCode).toBe(200);
    await query("UPDATE api_keys SET can_transcribe = false WHERE name = 'all'");
  });
});
