// Đọc thêm (spec 2026-12-22 Phần B, B1): trường mới của tin (quote, mentions, reactions, location, poll), cảm xúc từ listener,
// và các route đọc thẳng từ Zalo qua client giả (không gọi Zalo thật).
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createKey } from "../admin.js";
import { MessageStore } from "../listener/store.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient, type ZaloReadCall } from "../zalo/client.js";
import { ZaloRateLimit } from "../zalo/rateLimit.js";
import type { Reaction } from "../zalo/zcaTypes.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);

const reaction = (uidFrom: string, icon: string, msgIds: string[], ts: number, threadId = "g-bep"): Reaction => ({
  threadId, isSelf: false, isGroup: true,
  data: { actionId: "1", msgId: "r", cliMsgId: "r", msgType: "reaction", uidFrom, idTo: threadId, ts: String(ts), ttl: 0,
    content: { rMsg: msgIds.map((gMsgID) => ({ gMsgID, cMsgID: "0", msgType: 1 })), rIcon: icon as never, rType: 0, source: 0 } },
}) as Reaction;

describe.skipIf(!testDatabaseUrl)("B1 reads", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let connected = true;
  let now = 1_000_000;
  const keys = { all: "", bep: "" };
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const get = (url: string, key = keys.all) => server.inject({ method: "GET", url, headers: { authorization: `Bearer ${key}` } });

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "zalo_reads");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    for (const [id, type, tag] of [["g-bep", "group", "bep"], ["g-nang", "group", null], ["u-khach", "user", "bep"]] as const) {
      await query("INSERT INTO threads (id,account_id,type,name) VALUES ($1,1,$2,$1)", [id, type]);
      if (tag) {
        await query("INSERT INTO tags (name) VALUES ($1) ON CONFLICT DO NOTHING", [tag]);
        await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
      }
    }
    keys.all = (await createKey(database.pool, { name: "all", all: true, tags: [], threadIds: [] })).key;
    keys.bep = (await createKey(database.pool, { name: "bep", all: false, tags: ["bep"], threadIds: [] })).key;
    // Không đi qua ZaloRateLimit (nhịp 3 giây) cho nhanh; route vẫn chỉ thấy hàm đọc.
    server = buildServer({
      pool: database.pool, encryptionKey, listenerStatus: () => "connected", now: () => now,
      zaloReader: () => connected ? (call: ZaloReadCall) => client.read(call) : null,
    });
    await server.ready();
  });

  beforeEach(async () => {
    await query("TRUNCATE messages, message_reactions, api_events RESTART IDENTITY");
    client = new FakeZaloClient();
    connected = true;
    now += 10 * 60_000; // qua hạn đệm của lần trước
  });

  afterAll(async () => {
    await server?.close();
    await database?.drop();
  });

  it("adds quote, mentions, location and poll from the stored message, without calling Zalo", async () => {
    const raw = {
      quote: { globalMsgId: 111, ownerId: "u-a", fromD: "Chị A", msg: "Giá bao nhiêu em?", ts: 1766400000000 },
      mentions: [{ uid: "u-b", pos: 0, len: 4, type: 0 }, { uid: "u-c", pos: "x", len: 1 }],
    };
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,msg_type,text,raw) VALUES ('m1','g-bep','u-k',now(),'webchat','@Bảo dạ 200k ạ',$1)", [raw]);
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,msg_type,attachment,raw) VALUES ('m2','g-bep','u-k',now(),'chat.location.new',$1,'{}')",
      [{ title: "Cà phê", params: JSON.stringify({ latitude: 11.94, longitude: 108.45 }) }]);
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,msg_type,attachment,raw) VALUES ('m3','g-bep','u-k',now(),'group.poll',$1,'{}')",
      [{ action: "create", params: JSON.stringify({ pollId: 4321, question: "Đi đâu?" }) }]);
    const response = await get("/v1/threads/g-bep/messages?limit=10");
    expect(response.statusCode, response.body).toBe(200);
    const byId = Object.fromEntries(response.json<{ data: Record<string, unknown>[] }>().data.map((row) => [row.msg_id, row]));
    expect(byId.m1).toMatchObject({
      quote: { msg_id: "111", sender_uid: "u-a", sender_name: "Chị A", text: "Giá bao nhiêu em?", ts: "2025-12-22T10:40:00.000Z" },
      mentions: [{ uid: "u-b", pos: 0, len: 4 }], reactions: [], location: null, poll: null,
    });
    expect(byId.m2).toMatchObject({ quote: null, mentions: [], location: { latitude: 11.94, longitude: 108.45, title: "Cà phê" } });
    expect(byId.m3).toMatchObject({ poll: { poll_id: "4321", action: "create", question: "Đi đâu?" } });
    expect(client.reads).toEqual([]);
  });

  it("stores reactions from the listener: one per person, replaced by a newer one, removed by an empty icon", async () => {
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('m1','g-bep','u-k',now(),'hi','{}')");
    const store = new MessageStore(database.pool, 1, new ZaloRateLimit(new FakeZaloClient()));
    await store.saveReaction(reaction("u-a", "/-heart", ["m1"], 1000));
    await store.saveReaction(reaction("u-b", "/-strong", ["m1"], 1001));
    await store.saveReaction(reaction("u-a", ":>", ["m1"], 1002));
    await store.saveReaction(reaction("u-a", "/-rose", ["m1"], 900)); // cũ hơn: không đè
    const listed = (await get("/v1/threads/g-bep/messages")).json<{ data: { reactions: { uid: string; icon: string }[] }[] }>().data[0]!;
    expect(listed.reactions.map(({ uid, icon }) => [uid, icon])).toEqual([["u-b", "/-strong"], ["u-a", ":>"]]);
    await store.saveReaction(reaction("u-b", "", ["m1"], 1003));
    expect((await query("SELECT reactor_uid, icon FROM message_reactions")).rows).toEqual([{ reactor_uid: "u-a", icon: ":>" }]);
  });

  it("reads a poll of an in-scope poll message, and refuses other messages", async () => {
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,msg_type,attachment,raw) VALUES ('p1','g-bep','u-k',now(),'group.poll',$1,'{}')",
      [{ params: JSON.stringify({ pollId: 77 }) }]);
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,msg_type,attachment,raw) VALUES ('p2','g-nang','u-k',now(),'group.poll',$1,'{}')",
      [{ params: JSON.stringify({ pollId: 78 }) }]);
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('t1','g-bep','u-k',now(),'hi','{}')");
    client.readResults.getPollDetail = { poll_id: 77, question: "Ăn gì?", options: [{ content: "Phở", votes: 2 }] };
    const poll = await get("/v1/messages/p1/poll", keys.bep);
    expect(poll.statusCode, poll.body).toBe(200);
    expect(poll.json()).toEqual({ data: { poll_id: 77, question: "Ăn gì?", options: [{ content: "Phở", votes: 2 }] } });
    expect(client.reads).toEqual([{ name: "getPollDetail", pollId: 77 }]);
    expect((await get("/v1/messages/p2/poll", keys.bep)).statusCode).toBe(404);
    expect((await get("/v1/messages/t1/poll", keys.bep)).json()).toMatchObject({ error: { code: "no_poll" } });
    // Đệm 60 giây: gọi lại không hỏi Zalo lần nữa.
    await get("/v1/messages/p1/poll", keys.bep);
    expect(client.reads).toHaveLength(1);
  });

  it("reads reminders of a thread, and responses only for a reminder of that thread", async () => {
    client.readResults.getListReminder = [{ id: "r1", params: { title: "Họp" } }];
    client.readResults.getReminderResponses = { acceptMember: ["u-a"], rejectMember: [] };
    expect((await get("/v1/threads/g-bep/reminders?count=5", keys.bep)).json()).toEqual({ data: [{ id: "r1", params: { title: "Họp" } }] });
    expect(client.reads[0]).toEqual({ name: "getListReminder", threadId: "g-bep", kind: "group", page: 1, count: 5 });
    expect((await get("/v1/threads/g-bep/reminders/r1/responses", keys.bep)).json()).toEqual({ data: { acceptMember: ["u-a"], rejectMember: [] } });
    expect((await get("/v1/threads/g-bep/reminders/r9/responses", keys.bep)).statusCode).toBe(404);
    expect((await get("/v1/threads/g-nang/reminders", keys.bep)).statusCode).toBe(404);
    expect((await get("/v1/threads/u-khach/reminders", keys.bep)).statusCode).toBe(200);
  });

  it("reads group-only data only for groups", async () => {
    client.readResults.getListBoard = { items: [] };
    client.readResults.getPendingGroupMembers = { users: [] };
    client.readResults.getGroupBlockedMember = { blocked_members: [] };
    client.readResults.getGroupLinkDetail = { link: "https://zalo.me/g/x", enabled: 1 };
    for (const path of ["board", "members/pending", "members/blocked", "link"]) {
      if (path !== "link") expect((await get(`/v1/threads/g-bep/${path}`, keys.bep)).statusCode, path).toBe(200);
      if (path === "link") continue;
      expect((await get(`/v1/threads/u-khach/${path}`, keys.bep)).json(), path).toMatchObject({ error: { code: "not_a_group" } });
    }
    // Link mời: key hẹp không lấy được, dù nhóm trong phạm vi.
    expect((await get("/v1/threads/g-bep/link", keys.bep)).statusCode).toBe(403);
    expect((await get("/v1/threads/g-bep/link")).statusCode).toBe(200);
  });

  it("reads friends and conversation settings only with an all-chats key, never passing on the hidden-chat PIN", async () => {
    client.readResults.getAllFriends = [{ userId: "u-a" }];
    client.readResults.getHiddenConversations = { pin: "hashed-pin", threads: [{ is_group: 0, thread_id: "u-x" }] };
    expect((await get("/v1/friends", keys.bep)).statusCode).toBe(403);
    expect((await get("/v1/friends")).json()).toEqual({ data: [{ userId: "u-a" }] });
    const hidden = await get("/v1/conversations/hidden");
    expect(hidden.json()).toEqual({ data: { threads: [{ is_group: 0, thread_id: "u-x" }] } });
    expect(hidden.body).not.toContain("hashed-pin");
    expect((await get("/v1/conversations/labels", keys.bep)).statusCode).toBe(403);
    expect((await get("/v1/auto-replies", keys.bep)).statusCode).toBe(403);
    client.readResults.getAutoReplyList = { item: [], version: 1 };
    expect((await get("/v1/auto-replies")).json()).toEqual({ data: { item: [], version: 1 } });
  });

  it("searches stickers with any key and validates sticker ids", async () => {
    client.readResults.searchSticker = [{ sticker_id: 1 }];
    client.readResults.getStickersDetail = [{ id: 1, cateId: 2 }];
    expect((await get("/v1/stickers?q=cảm ơn&limit=5", keys.bep)).statusCode).toBe(200);
    expect(client.reads[0]).toEqual({ name: "searchSticker", keyword: "cảm ơn", limit: 5 });
    expect((await get("/v1/stickers/detail?ids=1,2", keys.bep)).statusCode).toBe(200);
    expect((await get("/v1/stickers/detail?ids=1;2", keys.bep)).statusCode).toBe(400);
  });

  it("does not let a strange quote time break the list, and shows reactions only for the message's own thread", async () => {
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('q1','g-bep','u-k',now(),'a',$1)", [{ quote: { globalMsgId: 1, ts: 1e30 } }]);
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('q2','g-bep','u-k',now(),'b',$1)", [{ quote: { globalMsgId: 2, ts: -5 } }]);
    await query("INSERT INTO message_reactions (msg_id,thread_id,reactor_uid,icon,ts) VALUES ('q1','g-nang','u-x','/-heart',now())");
    const response = await get("/v1/threads/g-bep/messages");
    expect(response.statusCode).toBe(200);
    const rows = response.json<{ data: { msg_id: string; quote: { ts: string | null }; reactions: unknown[] }[] }>().data;
    expect(rows.map((row) => [row.msg_id, row.quote.ts, row.reactions.length]).sort()).toEqual([["q1", null, 0], ["q2", null, 0]]);
  });

  it("shares one Zalo call between identical requests and caps reads per key", async () => {
    let release: (value: unknown) => void = () => undefined;
    client.read = async (call) => { client.reads.push(call); return new Promise((resolve) => { release = resolve; }); };
    const both = Promise.all([get("/v1/conversations/pinned"), get("/v1/conversations/pinned")]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    release({ threads: [] });
    const [first, second] = await both;
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(client.reads).toHaveLength(1);

    client.read = async (call) => { client.reads.push(call); return []; };
    const statuses: number[] = [];
    for (let i = 0; i < 25; i += 1) statuses.push((await get(`/v1/stickers?q=tu${i}`, keys.bep)).statusCode);
    expect(statuses.filter((status) => status === 200)).toHaveLength(20);
    expect(statuses.slice(20)).toEqual([429, 429, 429, 429, 429]);
  });

  it("answers 503 when the listener is not connected, and 502 when Zalo refuses", async () => {
    connected = false;
    expect((await get("/v1/friends")).json()).toMatchObject({ error: { code: "zalo_unavailable" } });
    connected = true;
    const refused = await get("/v1/conversations/muted");
    expect(refused.statusCode).toBe(502);
    expect(refused.json()).toMatchObject({ error: { code: "zalo_error" } });
  });
});
