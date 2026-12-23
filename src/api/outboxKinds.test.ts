// Nháp dạng mới (spec 2026-12-22 Phần B, B2): trả lời trích dẫn, @tên, định dạng, mức khẩn, sticker, danh thiếp, link, chuyển tiếp.
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);

type Draft = { id: string; kind: string; options: Record<string, unknown>; text: string; status: string; zalo_msg_ids: string[] };

const quotedRaw = { msgId: "q-1", cliMsgId: "c-1", uidFrom: "u-an", msgType: "webchat", ts: "1766400000000", content: "Mai họp mấy giờ?", ttl: 0 };

describe.skipIf(!testDatabaseUrl)("API v1 outbox kinds", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  const keys = { bot: "", bep: "" };

  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const call = (method: "GET" | "POST" | "PATCH", url: string, payload?: object, key = keys.bot) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const create = (body: object, key = keys.bot) => call("POST", "/v1/outbox", { source: "llm", text: "", ...body }, key);
  const created = async (body: object) => {
    const response = await create(body);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Draft>();
  };
  const send = (id: string) => call("POST", `/v1/outbox/${id}/send`, { confirm: true });
  const errorCodeOf = (response: { json: () => unknown }) => (response.json() as { error: { code: string } }).error.code;

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "outbox_kinds");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    for (const [id, type, tag] of [["g-bep", "group", "bep"], ["g-nang", "group", null], ["u-khach", "user", null]] as const) {
      await query("INSERT INTO threads (id,account_id,type,name) VALUES ($1,1,$2,$1)", [id, type]);
      if (tag) {
        await query("INSERT INTO tags (name) VALUES ($1) ON CONFLICT DO NOTHING", [tag]);
        await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
      }
    }
    for (const uid of ["u-an", "u-binh", "u-khach", "u-cu"]) await query("INSERT INTO people (uid,display_name) VALUES ($1,$1)", [uid]);
    await query("INSERT INTO members (thread_id,uid,role) VALUES ('g-bep','u-an','member'),('g-bep','u-binh','admin')");
    await query("INSERT INTO members (thread_id,uid,role,left_at) VALUES ('g-bep','u-cu','member',now())");
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.bep = (await createKey(database.pool, { name: "bep", all: false, tags: ["bep"], threadIds: [], canDraft: true })).key;
    server = buildServer({ pool: database.pool, encryptionKey, listenerStatus: () => "connected", zaloClient: () => client });
    await server.ready();
  });

  beforeEach(async () => {
    await query("TRUNCATE outbox, outbox_files, api_events, messages RESTART IDENTITY");
    for (const thread of ["g-bep", "g-nang", "u-khach"]) {
      await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ($1,$2,'u-an',now() - interval '1 hour','Tin gốc của ' || $2,'{}')", [`m-${thread}`, thread]);
    }
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('q-1','g-bep','u-an',now(),'Mai họp mấy giờ?',$1)", [quotedRaw]);
    // zca-js không trích được bình chọn, hay tin webchat có nội dung không phải chữ.
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,raw) VALUES ('q-poll','g-bep','u-an',now(),$1),('q-photo','g-bep','u-an',now(),$2)",
      [{ ...quotedRaw, msgId: "q-poll", msgType: "group.poll", content: { action: "x" } }, { ...quotedRaw, msgId: "q-photo", content: { href: "x" } }]);
    client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    client.sendScript = async () => ({ msgId: "z-1" });
    vi.stubEnv("SEND_MODE", "approve");
  });

  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    await server?.close();
    await database?.drop();
  });

  it("keeps a plain draft a message with empty options, and stores the Zalo message id after sending", async () => {
    const draft = await created({ thread_id: "g-bep", text: "Dạ" });
    expect(draft).toMatchObject({ kind: "message", options: {}, zalo_msg_ids: [] });
    const response = await send(draft.id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json<Draft>()).toMatchObject({ status: "sent", zalo_msg_ids: ["z-1"] });
    expect(client.sent).toEqual([{ text: "Dạ", threadId: "g-bep", kind: "group" }]);
  });

  it("sends a reply that quotes the stored message, with mentions, styles and urgency", async () => {
    const draft = await created({
      thread_id: "g-bep", text: "@An 9 giờ nhé",
      options: { quote_msg_id: "q-1", mentions: [{ uid: "u-an", pos: 0, len: 3 }], styles: [{ start: 4, len: 5, st: "b" }], urgency: 1 },
    });
    expect((await send(draft.id)).statusCode).toBe(200);
    expect(client.sent[0]!.extras).toEqual({
      quote: { content: "Mai họp mấy giờ?", msgType: "webchat", propertyExt: undefined, uidFrom: "u-an", msgId: "q-1", cliMsgId: "c-1", ts: "1766400000000", ttl: 0 },
      mentions: [{ uid: "u-an", pos: 0, len: 3 }], styles: [{ start: 4, len: 5, st: "b" }], urgency: 1,
    });
  });

  it("refuses a quote from another chat, a mention outside the text or of a non-member, mentions in a private chat, and an unknown style", async () => {
    const cases: [object, string][] = [
      [{ thread_id: "g-nang", text: "x", options: { quote_msg_id: "q-1" } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "@An", options: { mentions: [{ uid: "u-an", pos: 1, len: 3 }] } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "@Cũ", options: { mentions: [{ uid: "u-cu", pos: 0, len: 3 }] } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "@Lạ", options: { mentions: [{ uid: "u-la", pos: 0, len: 3 }] } }, "invalid_options"],
      [{ thread_id: "u-khach", text: "@An", options: { mentions: [{ uid: "u-an", pos: 0, len: 3 }] } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "abc", options: { styles: [{ start: 0, len: 9, st: "b" }] } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "abc", options: { styles: [{ start: 0, len: 1, st: "ind_$" }] } }, "invalid_request"],
      [{ thread_id: "g-bep", text: "abc", options: { urgency: 3 } }, "invalid_request"],
      [{ thread_id: "g-bep", text: "abc", options: { sticker_id: 1 } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "@An@An", options: { mentions: [{ uid: "u-an", pos: 0, len: 3 }, { uid: "u-binh", pos: 2, len: 3 }] } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "", options: { urgency: 2 } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "x", options: { quote_msg_id: "q-poll" } }, "invalid_options"],
      [{ thread_id: "g-bep", text: "x", options: { quote_msg_id: "q-photo" } }, "invalid_options"],
    ];
    for (const [body, code] of cases) {
      const response = await create(body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorCodeOf(response), JSON.stringify(body)).toBe(code);
    }
    // @-1 là cả nhóm.
    expect((await create({ thread_id: "g-bep", text: "@All", options: { mentions: [{ uid: "-1", pos: 0, len: 4 }] } })).statusCode).toBe(201);
    expect((await query("SELECT count(*)::int AS n FROM outbox")).rows[0].n).toBe(1);
  });

  it("does not send a reply when the quoted message was recalled after drafting", async () => {
    const draft = await created({ thread_id: "g-bep", text: "Dạ", options: { quote_msg_id: "q-1" } });
    await query("UPDATE messages SET recalled_at = now() WHERE msg_id = 'q-1'");
    const response = await send(draft.id);
    expect(response.statusCode).toBe(409);
    expect(errorCodeOf(response)).toBe("quote_gone");
    expect(client.sent).toEqual([]);
    expect((await query("SELECT status FROM outbox WHERE id = $1", [draft.id])).rows[0].status).toBe("draft");
  });

  it("rechecks mention positions against new text on edit", async () => {
    const draft = await created({ thread_id: "g-bep", text: "@An ơi", options: { mentions: [{ uid: "u-an", pos: 0, len: 3 }] } });
    const shorter = await call("PATCH", `/v1/outbox/${draft.id}`, { text: "@A" });
    expect(shorter.statusCode).toBe(400);
    const replaced = await call("PATCH", `/v1/outbox/${draft.id}`, { text: "Dạ", options: {} });
    expect(replaced.statusCode, replaced.body).toBe(200);
    expect(replaced.json<Draft>()).toMatchObject({ text: "Dạ", options: {} });
  });

  it("sends a sticker, a contact card and a link through their own Zalo calls", async () => {
    const sticker = await created({ thread_id: "u-khach", kind: "sticker", options: { sticker_id: 46_993, cate_id: 10_405 } });
    const card = await created({ thread_id: "u-khach", kind: "card", options: { user_id: "1234567890" } }).catch(() => null);
    expect(card).toBeNull();
    await query("INSERT INTO people (uid) VALUES ('1234567890')");
    // Có trong danh bạ nhưng chưa ở cuộc chat nào: vẫn không được.
    expect((await create({ thread_id: "u-khach", kind: "card", options: { user_id: "1234567890" } })).statusCode).toBe(400);
    await query("INSERT INTO members (thread_id,uid,role) VALUES ('g-nang','1234567890','member')");
    const card2 = await created({ thread_id: "u-khach", kind: "card", options: { user_id: "1234567890" } });
    const link = await created({ thread_id: "u-khach", kind: "link", text: "Thực đơn", options: { url: "https://example.com/menu" } });
    for (const draft of [sticker, card2, link]) expect((await send(draft.id)).statusCode).toBe(200);
    expect(client.sent.map((entry) => entry.special)).toEqual([
      { name: "sendSticker", sticker: { id: 46_993, cateId: 10_405, type: 1 } },
      { name: "sendCard", userId: "1234567890" },
      { name: "sendLink", link: "https://example.com/menu", msg: "Thực đơn" },
    ]);
  });

  it("refuses a sticker or card with text, a non-http link, a link with credentials, and files on a non-message draft", async () => {
    for (const body of [
      { thread_id: "u-khach", kind: "sticker", text: "x", options: { sticker_id: 1, cate_id: 1 } },
      { thread_id: "u-khach", kind: "sticker", options: { sticker_id: 1 } },
      { thread_id: "u-khach", kind: "card", text: "x", options: { user_id: "123" } },
      { thread_id: "u-khach", kind: "card", options: { user_id: "0903123456x" } },
      { thread_id: "u-khach", kind: "link", options: { url: "javascript:alert(1)" } },
      { thread_id: "u-khach", kind: "link", options: { url: "ftp://example.com/a" } },
      { thread_id: "u-khach", kind: "link", options: { url: "https://user:pw@example.com/" } },
      { thread_id: "u-khach", kind: "link", options: { quote_msg_id: "q-1", url: "https://example.com/" } },
    ]) {
      expect((await create(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const sticker = await created({ thread_id: "u-khach", kind: "sticker", options: { sticker_id: 1, cate_id: 1 } });
    const upload = await call("POST", `/v1/outbox/${sticker.id}/files`, { filename: "a.txt", media_type: "text/plain", data_base64: "aGk=" });
    expect(upload.statusCode).toBe(409);
  });

  it("forwards the text of a message the key can read, and refuses to edit it", async () => {
    const draft = await created({ thread_id: "u-khach", kind: "forward", options: { msg_id: "m-g-nang" } });
    expect(draft.text).toBe("Tin gốc của g-nang");
    expect((await call("PATCH", `/v1/outbox/${draft.id}`, { text: "khác" })).statusCode).toBe(409);
    expect((await send(draft.id)).statusCode).toBe(200);
    expect(client.sent[0]!.special).toEqual({ name: "forwardMessage", message: "Tin gốc của g-nang" });
  });

  it("refuses a contact card of someone only seen in a chat outside the key's scope, like an unknown one", async () => {
    await query("INSERT INTO members (thread_id,uid,role) VALUES ('g-nang','u-khach','member') ON CONFLICT DO NOTHING");
    const outside = await create({ thread_id: "g-bep", kind: "card", options: { user_id: "1234567891" } }, keys.bep);
    await query("INSERT INTO people (uid) VALUES ('1234567891') ON CONFLICT DO NOTHING");
    await query("INSERT INTO members (thread_id,uid,role) VALUES ('g-nang','1234567891','member') ON CONFLICT DO NOTHING");
    const hidden = await create({ thread_id: "g-bep", kind: "card", options: { user_id: "1234567891" } }, keys.bep);
    expect([outside.statusCode, hidden.statusCode]).toEqual([400, 400]);
    expect(hidden.json()).toEqual(outside.json());
  });

  it("does not send a draft whose stored options were changed behind the API, and leaves it a draft", async () => {
    const draft = await created({ thread_id: "u-khach", kind: "sticker", options: { sticker_id: 1, cate_id: 1 } });
    await query("UPDATE outbox SET options = '{\"sticker_id\": \"1\"}' WHERE id = $1", [draft.id]);
    const response = await send(draft.id);
    expect(response.statusCode).toBe(409);
    expect(errorCodeOf(response)).toBe("invalid_options");
    expect(client.sent).toEqual([]);
    expect((await query("SELECT status FROM outbox WHERE id = $1", [draft.id])).rows[0].status).toBe("draft");
  });

  it("answers 404 when the forwarded message is outside the key's scope, like a missing one", async () => {
    const outside = await create({ thread_id: "g-bep", kind: "forward", options: { msg_id: "m-g-nang" } }, keys.bep);
    const missing = await create({ thread_id: "g-bep", kind: "forward", options: { msg_id: "khong-co" } }, keys.bep);
    expect([outside.statusCode, missing.statusCode]).toEqual([404, 404]);
    expect(outside.json()).toEqual(missing.json());
    const changed = await create({ thread_id: "g-bep", kind: "forward", text: "sửa", options: { msg_id: "m-g-bep" } }, keys.bep);
    expect(changed.statusCode).toBe(400);
  });
});
