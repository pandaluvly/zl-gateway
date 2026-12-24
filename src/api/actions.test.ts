// Hàng chờ thao tác thường (spec 2026-12-22 Phần B, B3).
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { ActionFailedError, ActionService } from "../actions/index.js";
import { FakeZaloClient, type ZaloReadCall } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);

type Action = { id: string; action: string; thread_id: string | null; params: Record<string, unknown>; status: string; error: string | null; result: unknown };

describe.skipIf(!testDatabaseUrl)("API v1 actions", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let connected: boolean;
  let clock = 1_000_000;
  const keys = { bot: "", bep: "", plain: "" };

  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const call = (method: "GET" | "POST", url: string, payload?: object, key = keys.bot) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const create = (body: object, key = keys.bot) => call("POST", "/v1/actions", body, key);
  const created = async (body: object, key = keys.bot) => {
    const response = await create(body, key);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Action>();
  };
  const run = (id: string, key = keys.bot, body: object = { confirm: true }) => call("POST", `/v1/actions/${id}/run`, body, key);
  const codeOf = (response: { json: () => unknown }) => (response.json() as { error: { code: string } }).error.code;
  const statusOf = async (id: string) => (await query("SELECT status FROM zalo_actions WHERE id = $1", [id])).rows[0]?.status as string;

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "actions_api");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    for (const [id, type, tag] of [["g-bep", "group", "bep"], ["g-nang", "group", null], ["u-khach", "user", "bep"]] as const) {
      await query("INSERT INTO threads (id,account_id,type,name) VALUES ($1,1,$2,$1)", [id, type]);
      if (tag) {
        await query("INSERT INTO tags (name) VALUES ($1) ON CONFLICT DO NOTHING", [tag]);
        await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
      }
    }
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.bep = (await createKey(database.pool, { name: "bep", all: false, tags: ["bep"], threadIds: [], canDraft: true })).key;
    keys.plain = (await createKey(database.pool, { name: "reader", all: true, tags: [], threadIds: [] })).key;
    server = buildServer({ pool: database.pool, encryptionKey, listenerStatus: () => "connected", zaloClient: () => connected ? client : null,
      // Mỗi lần đọc cách nhau 10 phút: không dính trần 20 lần/phút và đệm của lần trước.
      now: () => (clock += 600_000), zaloReader: () => connected ? (call: ZaloReadCall) => client.read(call) : null });
    await server.ready();
  });

  beforeEach(async () => {
    await query("TRUNCATE action_confirmations, label_backups, zalo_actions, outbox, outbox_files, api_events, messages RESTART IDENTITY");
    await query(`INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,ts,msg_type,text,attachment,raw) VALUES
      ('m-1','c-1','g-bep','u-an',now(),'webchat','Mai họp nhé',NULL,'{}'),
      ('m-poll','c-p','g-bep','u-an',now(),'group.poll',NULL,'{"action":"msginfo.actionlist","params":"{\\"pollId\\":4242,\\"question\\":\\"Ăn gì?\\"}"}','{}'),
      ('m-nang','c-n','g-nang','u-an',now(),'webchat','Khác',NULL,'{}')`);
    client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    client.readResults = {
      getPollDetail: { options: [{ option_id: 1, content: "Cơm", voted: true }, { option_id: 2, content: "Phở", voted: false }] },
      getListReminder: [{ id: "r-1", params: { title: "Họp" }, startTime: 1_800_000_000_000 }],
      getListBoard: { items: [{ boardType: 1, data: { id: "n-1", params: { title: "Nội quy" } } }, { boardType: 2, data: { id: "pin-1", params: {} } }] },
    };
    connected = true;
    vi.stubEnv("SEND_MODE", "approve");
  });

  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    await server?.close();
    await database?.drop();
  });

  it("answers 403 to a key without the outbox permission, on every action route", async () => {
    for (const [method, url, payload] of [
      ["POST", "/v1/actions", { action: "conversation.pin", thread_id: "g-bep" }], ["GET", "/v1/actions", undefined],
      ["GET", "/v1/actions/1", undefined], ["POST", "/v1/actions/1/run", { confirm: true }], ["POST", "/v1/actions/1/reject", undefined],
    ] as const) {
      expect((await call(method, url, payload, keys.plain)).statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it("creates a draft without calling Zalo, and runs it once only after confirm", async () => {
    const action = await created({ action: "poll.create", thread_id: "g-bep", params: { question: " Ăn trưa gì? ", options: ["Cơm", "Phở"] } });
    expect(action).toMatchObject({ status: "draft", params: { question: "Ăn trưa gì?", options: ["Cơm", "Phở"], multiple: false, anonymous: false } });
    expect(client.acts).toEqual([]);
    for (const body of [{}, { confirm: "true" }, { confirm: false }]) expect((await run(action.id, keys.bot, body)).statusCode).toBe(400);
    expect(client.acts).toEqual([]);
    client.actScript = async () => ({ poll_id: 7 });
    const response = await run(action.id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json<Action>()).toMatchObject({ status: "done", result: { poll_id: 7 } });
    expect(client.acts).toEqual([{ name: "createPoll", groupId: "g-bep", question: "Ăn trưa gì?", options: ["Cơm", "Phở"],
      allowMultiChoices: false, allowAddNewOption: false, hideVotePreview: false, isAnonymous: false }]);
    expect((await run(action.id)).statusCode).toBe(409);
    expect(client.acts).toHaveLength(1);
  });

  it("does nothing while SEND_MODE is not approve, and keeps the draft", async () => {
    const action = await created({ action: "conversation.pin", thread_id: "g-bep" });
    for (const mode of ["off", "", "APPROVE"]) {
      vi.stubEnv("SEND_MODE", mode);
      const response = await run(action.id);
      expect(response.statusCode).toBe(409);
      expect(codeOf(response)).toBe("send_disabled");
    }
    expect(client.acts).toEqual([]);
    expect(await statusOf(action.id)).toBe("draft");
  });

  it("answers 404 for a chat or action outside the key's scope, and hides account-wide actions from a scoped key", async () => {
    expect((await create({ action: "conversation.pin", thread_id: "g-nang" }, keys.bep)).statusCode).toBe(404);
    const outside = await created({ action: "conversation.pin", thread_id: "g-nang" });
    const account = await created({ action: "quick_message.add", params: { keyword: "chao", text: "Dạ em chào anh chị" } });
    for (const id of [outside.id, account.id]) {
      expect((await call("GET", `/v1/actions/${id}`, undefined, keys.bep)).statusCode).toBe(404);
      expect((await run(id, keys.bep)).statusCode).toBe(404);
    }
    expect((await call("GET", "/v1/actions", undefined, keys.bep)).json<{ data: Action[] }>().data).toEqual([]);
    expect((await create({ action: "quick_message.add", params: { keyword: "chao", text: "x" } }, keys.bep)).statusCode).toBe(403);
    expect(client.acts).toEqual([]);
  });

  it("refuses wrong params, group-only actions in a private chat, and targets in another chat", async () => {
    for (const body of [
      { action: "poll.create", thread_id: "g-bep", params: { question: "x", options: ["A"] } },
      { action: "poll.create", thread_id: "g-bep", params: { question: "x", options: ["A", "A"] } },
      { action: "poll.create", thread_id: "g-bep", params: { question: "x", options: ["A", "B"], expires_at: "2000-01-01T00:00:00Z" } },
      { action: "poll.create", thread_id: "u-khach", params: { question: "x", options: ["A", "B"] } },
      { action: "poll.create", thread_id: "g-bep", params: { question: "x", options: ["A", "B"], extra: 1 } },
      { action: "poll.vote", thread_id: "g-bep", params: { poll_msg_id: "m-1", option_ids: [1] } },
      { action: "poll.vote", thread_id: "g-nang", params: { poll_msg_id: "m-poll", option_ids: [1] } },
      { action: "reaction.add", thread_id: "g-nang", params: { msg_id: "m-1", icon: "heart" } },
      { action: "reaction.add", thread_id: "g-bep", params: { msg_id: "m-1", icon: "bomb" } },
      { action: "conversation.mute", thread_id: "g-bep", params: { duration: "2h" } },
      { action: "conversation.pin", thread_id: "g-bep", params: { x: 1 } },
      { action: "conversation.pin" },
      { action: "quick_message.add", thread_id: "g-bep", params: { keyword: "chao", text: "x" } },
      { action: "message.undo", thread_id: "g-bep", params: { outbox_id: "1" } },
      { action: "account.logout", thread_id: "g-bep" },
    ]) {
      const response = await create(body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await query("SELECT count(*)::int AS n FROM zalo_actions")).rows[0].n).toBe(0);
  });

  it("reads the poll id, the message ids and the chat type from the database when running", async () => {
    const vote = await created({ action: "poll.vote", thread_id: "g-bep", params: { poll_msg_id: "m-poll", option_ids: [1, 2] } });
    const react = await created({ action: "reaction.add", thread_id: "u-khach", params: { msg_id: "m-k", icon: "like" } }).catch(() => null);
    expect(react).toBeNull();
    await query("INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('m-k','c-k','u-khach','u-khach',now(),'hi','{}')");
    const like = await created({ action: "reaction.add", thread_id: "u-khach", params: { msg_id: "m-k", icon: "like" } });
    const hide = await created({ action: "message.delete_for_me", thread_id: "g-bep", params: { msg_id: "m-1" } });
    const mute = await created({ action: "conversation.mute", thread_id: "g-bep", params: { duration: "until_8am" } });
    for (const action of [vote, like, hide, mute]) expect((await run(action.id)).statusCode).toBe(200);
    expect(client.acts).toEqual([
      { name: "votePoll", pollId: 4242, optionIds: [1, 2] },
      { name: "addReaction", threadId: "u-khach", kind: "user", icon: "/-strong", msgId: "m-k", cliMsgId: "c-k" },
      { name: "deleteMessageForMe", threadId: "g-bep", kind: "group", msgId: "m-1", cliMsgId: "c-1", uidFrom: "u-an" },
      { name: "setMute", threadId: "g-bep", kind: "group", mute: true, duration: "until8AM" },
    ]);
  });

  it("does not run when the target was recalled after drafting, and keeps the draft", async () => {
    const action = await created({ action: "reaction.add", thread_id: "g-bep", params: { msg_id: "m-1", icon: "heart" } });
    await query("UPDATE messages SET recalled_at = now() WHERE msg_id = 'm-1'");
    const response = await run(action.id);
    expect(response.statusCode).toBe(409);
    expect(codeOf(response)).toBe("target_gone");
    expect(client.acts).toEqual([]);
    expect(await statusOf(action.id)).toBe("draft");
  });

  it("recalls only messages the gateway sent in this chat, once the listener has seen them", async () => {
    await query("INSERT INTO outbox (thread_id,text,source,status,created_by,zalo_msg_ids) VALUES ('g-bep','Dạ','llm','sent','bot','{z-1,z-2}'),('g-bep','x','llm','draft','bot','{}')");
    expect((await create({ action: "message.undo", thread_id: "g-bep", params: { outbox_id: "2" } })).statusCode).toBe(400);
    expect((await create({ action: "message.undo", thread_id: "g-nang", params: { outbox_id: "1" } })).statusCode).toBe(400);
    const undo = await created({ action: "message.undo", thread_id: "g-bep", params: { outbox_id: "1" } });
    const early = await run(undo.id);
    expect([early.statusCode, codeOf(early)]).toEqual([409, "target_gone"]);
    await query("INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('z-1','cz-1','g-bep','me',now(),'Dạ','{}'),('z-2','cz-2','g-bep','me',now(),NULL,'{}')");
    const done = await run(undo.id);
    expect(done.statusCode, done.body).toBe(200);
    expect(client.acts).toEqual([
      { name: "undo", threadId: "g-bep", kind: "group", msgId: "z-1", cliMsgId: "cz-1" },
      { name: "undo", threadId: "g-bep", kind: "group", msgId: "z-2", cliMsgId: "cz-2" },
    ]);
  });

  it("marks a refused action failed with a short code, does not retry, and keeps what already went through", async () => {
    const action = await created({ action: "conversation.archive", thread_id: "g-bep" });
    client.actScript = async () => { throw Object.assign(new Error("Zalo nói gì đó có nội dung"), { code: 114 }); };
    const response = await run(action.id);
    expect(response.statusCode).toBe(502);
    expect(response.json<{ item: Action }>().item).toMatchObject({ status: "failed", error: "zalo_114" });
    expect((await run(action.id)).statusCode).toBe(409);
    expect(client.acts).toHaveLength(1);
  });

  it("answers 503 without a Zalo session and 429 past 30 actions in 10 minutes", async () => {
    const action = await created({ action: "conversation.pin", thread_id: "g-bep" });
    connected = false;
    expect((await run(action.id)).statusCode).toBe(503);
    expect(await statusOf(action.id)).toBe("draft");
    connected = true;
    await query("INSERT INTO zalo_actions (thread_id,action,status,approved_at) SELECT 'g-bep','conversation.pin','done',now() FROM generate_series(1,30)");
    const limited = await run(action.id);
    expect([limited.statusCode, codeOf(limited)]).toEqual([429, "rate_limited"]);
    expect(client.acts).toEqual([]);
  });

  it("shows what the action will touch, looked up by the gateway", async () => {
    await query("INSERT INTO outbox (thread_id,text,source,status,created_by,zalo_msg_ids) VALUES ('g-bep','Dạ em gửi','llm','sent','bot','{z-1}')");
    // Mã viết kiểu khác không được lọt: xem trước phải luôn tra ra đúng nháp sẽ thu hồi.
    for (const id of ["0001", "0"]) expect((await create({ action: "message.undo", thread_id: "g-bep", params: { outbox_id: id } })).statusCode).toBe(400);
    const target = async (body: object) => (await created(body) as Action & { target: unknown }).target;
    expect(await target({ action: "reaction.add", thread_id: "g-bep", params: { msg_id: "m-1", icon: "like" } })).toMatchObject({ kind: "message", text: "Mai họp nhé", recalled: false });
    expect(await target({ action: "message.undo", thread_id: "g-bep", params: { outbox_id: "1" } })).toMatchObject({ kind: "draft", text: "Dạ em gửi" });
    expect(await target({ action: "poll.vote", thread_id: "g-bep", params: { poll_msg_id: "m-poll", option_ids: [2] } }))
      .toEqual({ kind: "poll", question: "Ăn gì?", options: [{ id: 2, text: "Phở" }], recalled: false });
    expect(await target({ action: "reminder.remove", thread_id: "g-bep", params: { reminder_id: "r-1" } })).toEqual({ kind: "reminder", title: "Họp", start_at: "2027-01-15T08:00:00.000Z" });
    expect(await target({ action: "note.edit", thread_id: "g-bep", params: { note_id: "n-1", text: "Mới" } })).toEqual({ kind: "note", title: "Nội quy" });
    expect(await target({ action: "conversation.pin", thread_id: "g-bep" })).toBeNull();
    await query("UPDATE messages SET recalled_at = now()");
    const list = (await call("GET", "/v1/actions")).json<{ data: { action: string; target: { text?: unknown; question?: unknown } }[] }>().data;
    expect(list).toHaveLength(6);
    expect(list.find((item) => item.action === "reaction.add")?.target.text).toBeNull();
    expect(list.find((item) => item.action === "poll.vote")?.target.question).toBeNull();
  });

  it("only touches a reminder, note or poll option that Zalo lists in this very chat, both when drafting and when running", async () => {
    // Zalo dùng chung một lệnh xoá cho nhắc hẹn và ghi chú: mã ghi chú không được lọt vào reminder.remove.
    for (const body of [
      { action: "reminder.remove", thread_id: "g-bep", params: { reminder_id: "n-1" } },
      { action: "reminder.edit", thread_id: "g-bep", params: { reminder_id: "r-9", title: "x", start_at: "2027-01-01T00:00:00Z" } },
      { action: "note.edit", thread_id: "g-bep", params: { note_id: "pin-1", text: "x" } },
      { action: "poll.vote", thread_id: "g-bep", params: { poll_msg_id: "m-poll", option_ids: [3] } },
    ]) expect((await create(body)).statusCode, JSON.stringify(body)).toBe(400);
    const remove = await created({ action: "reminder.remove", thread_id: "g-bep", params: { reminder_id: "r-1" } });
    expect(client.reads.at(-1)).toMatchObject({ name: "getListReminder", threadId: "g-bep", kind: "group" });
    const good = client.readResults.getListReminder;
    for (const list of [[], [{ id: "r-1", params: { title: "Họp khác" }, startTime: 1_800_000_000_000 }]]) {
      client.readResults.getListReminder = list;
      const response = await run(remove.id);
      expect([response.statusCode, codeOf(response)]).toEqual([409, "target_gone"]);
    }
    // Chat riêng: Zalo đặt mã ở `reminderId`.
    client.readResults.getListReminder = [{ reminderId: "r-2", params: { title: "Gọi lại" }, startTime: 1_800_000_000_000 }];
    const personal = await created({ action: "reminder.remove", thread_id: "u-khach", params: { reminder_id: "r-2" } });
    expect(personal).toMatchObject({ target: { kind: "reminder", title: "Gọi lại" } });
    expect(client.reads.at(-1)).toMatchObject({ threadId: "u-khach", kind: "user" });
    // Đọc Zalo hỏng: không chạy, giữ nháp.
    delete client.readResults.getListReminder;
    expect((await run(remove.id)).statusCode).toBe(502);
    expect(await statusOf(remove.id)).toBe("draft");
    expect(client.acts).toEqual([]);
    client.readResults.getListReminder = good;
    expect((await run(remove.id)).statusCode).toBe(200);
    expect(client.acts).toEqual([{ name: "removeReminder", threadId: "g-bep", kind: "group", reminderId: "r-1" }]);
  });

  it("keeps the account's own votes when adding poll options", async () => {
    const add = await created({ action: "poll.add_options", thread_id: "g-bep", params: { poll_msg_id: "m-poll", options: ["Bún"] } });
    expect((await run(add.id)).statusCode).toBe(200);
    expect(client.acts).toEqual([{ name: "addPollOptions", pollId: 4242, options: ["Bún"], votedOptionIds: [1] }]);
  });

  it("does nothing others can see in a chat where nobody wrote in 30 days, but still allows private and cleanup actions", async () => {
    await query("UPDATE messages SET ts = now() - interval '31 days'");
    await query("INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('m-me','c-me','g-bep','me',now(),'tin của mình','{}')");
    for (const body of [
      { action: "poll.create", thread_id: "g-bep", params: { question: "x", options: ["A", "B"] } },
      { action: "note.create", thread_id: "g-bep", params: { text: "x" } },
      { action: "reminder.create", thread_id: "u-khach", params: { title: "x", start_at: "2027-01-01T00:00:00Z" } },
      { action: "reaction.add", thread_id: "g-bep", params: { msg_id: "m-1", icon: "heart" } },
    ]) {
      const action = await created(body);
      const response = await run(action.id);
      expect([response.statusCode, codeOf(response)], body.action).toEqual([409, "no_recent_incoming"]);
      expect(await statusOf(action.id)).toBe("draft");
    }
    expect(client.acts).toEqual([]);
    for (const body of [{ action: "conversation.pin", thread_id: "g-bep" }, { action: "poll.lock", thread_id: "g-bep", params: { poll_msg_id: "m-poll" } }]) {
      expect((await run((await created(body)).id)).statusCode).toBe(200);
    }
  });

  describe("labels", () => {
    const labels = () => ({ version: 5, lastUpdateTime: 1, labelData: [
      { id: 1, text: "Khách", conversations: ["gg-nang", "gxa"], color: "#f00", odd: { keep: [1, 2] } },
      { id: 2, text: "Việc", conversations: [] as string[], color: "#0f0" },
    ] });
    let zalo: ReturnType<typeof labels>;
    const chatsOf = (id: number) => zalo.labelData.find((label) => label.id === id)?.conversations;

    beforeEach(() => {
      zalo = labels();
      client.read = async (call) => { client.reads.push(call); return structuredClone(zalo); };
      client.actScript = async (call) => {
        if (call.name !== "updateLabels") throw new Error("unexpected");
        zalo = { ...zalo, version: zalo.version + 1, labelData: structuredClone(call.labelData) as never };
        return zalo;
      };
    });

    it("adds and removes one group, keeping every other label and unknown field, and saves the old set", async () => {
      const add = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      expect(add).toMatchObject({ target: { kind: "label", label: "Việc", current_label: null } });
      const done = await run(add.id);
      expect(done.statusCode, done.body).toBe(200);
      // Kết quả không chép mã các cuộc chat khác.
      expect(done.json<Action>().result).toEqual({ changed: true });
      const expected = labels().labelData;
      expected[1]!.conversations = ["gg-bep"];
      expect(zalo.labelData).toEqual(expected);
      expect(client.acts[0]).toMatchObject({ name: "updateLabels", version: 5 });
      expect((await query("SELECT label_data, version::int AS version FROM label_backups")).rows).toEqual([{ label_data: labels().labelData, version: 5 }]);
      const remove = await created({ action: "label.remove", thread_id: "g-bep", params: { label_id: 2 } });
      expect((await run(remove.id)).statusCode).toBe(200);
      expect(zalo.labelData).toEqual(labels().labelData);
    });

    it("writes nothing when the group is already in the wanted state", async () => {
      const add = await created({ action: "label.add", thread_id: "g-nang", params: { label_id: 1 } });
      expect((await run(add.id)).json<Action>()).toMatchObject({ status: "done", result: { changed: false } });
      expect(client.acts).toEqual([]);
      expect((await query("SELECT 1 FROM label_backups")).rows).toEqual([]);
    });

    it("moves a group from another label only with replace", async () => {
      const refused = await create({ action: "label.add", thread_id: "g-nang", params: { label_id: 2 } });
      expect([refused.statusCode, codeOf(refused)]).toEqual([409, "has_other_label"]);
      const move = await created({ action: "label.add", thread_id: "g-nang", params: { label_id: 2, replace: true } });
      expect(move).toMatchObject({ target: { label: "Việc", current_label: "Khách" } });
      expect((await run(move.id)).statusCode).toBe(200);
      expect([chatsOf(1), chatsOf(2)]).toEqual([["gxa"], ["gg-nang"]]);
    });

    it("is only for keys that see every chat, also for a draft made by such a key, and only for groups", async () => {
      expect((await create({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } }, keys.bep)).statusCode).toBe(403);
      expect((await create({ action: "label.add", thread_id: "u-khach", params: { label_id: 2 } })).statusCode).toBe(400);
      expect((await create({ action: "label.add", thread_id: "g-bep", params: { label_id: 9 } })).statusCode).toBe(400);
      const add = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      expect((await run(add.id, keys.bep)).statusCode).toBe(404);
      expect((await call("GET", "/v1/actions", undefined, keys.bep)).json()).toEqual({ data: [] });
      expect(client.acts).toEqual([]);
    });

    it("does not run after the group's label changed, or when the labels cannot be read or understood", async () => {
      const add = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      zalo.labelData[0]!.conversations.push("gg-bep");
      expect(codeOf(await run(add.id))).toBe("target_gone");
      for (const odd of [null, {}, { labelData: "[]", version: 1 }, { labelData: [{ id: 2, text: "x" }], version: 1 }, { labelData: labels().labelData }]) {
        client.read = async () => odd;
        expect(codeOf(await run(add.id)), JSON.stringify(odd)).toBe("target_gone");
      }
      client.read = async () => { throw new Error("down"); };
      expect((await run(add.id)).statusCode).toBe(502);
      expect(await statusOf(add.id)).toBe("draft");
      expect(client.acts).toEqual([]);
    });

    it("reports an unclear result, and writes only once, when the set read back is different or unreadable", async () => {
      const write = client.actScript;
      const mismatch = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      client.actScript = async (call) => { await write(call); zalo.labelData[0]!.conversations = []; return zalo; };
      const response = await run(mismatch.id);
      expect([response.statusCode, codeOf(response), response.json<{ item: Action }>().item.error]).toEqual([502, "result_unknown", "labels_mismatch"]);
      expect(client.acts).toHaveLength(1);
      zalo = labels();
      const unread = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      client.actScript = async (call) => { await write(call); client.read = async () => { throw new Error("down"); }; return zalo; };
      expect((await run(unread.id)).json<{ item: Action }>().item.error).toBe("labels_unverified");
      expect(client.acts).toHaveLength(2);
    });

    it("runs label actions one after another, so none is lost", async () => {
      const first = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      const second = await created({ action: "label.add", thread_id: "g-nang", params: { label_id: 2, replace: true } });
      const write = client.actScript;
      client.actScript = async (call) => { await new Promise((resolve) => setTimeout(resolve, 50)); return write(call); };
      const responses = await Promise.all([run(first.id), run(second.id)]);
      expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
      expect([...chatsOf(2) ?? []].sort()).toEqual(["gg-bep", "gg-nang"]);
      expect(chatsOf(1)).toEqual(["gxa"]);
    });

    it("has the old set saved before Zalo is called", async () => {
      const add = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      const write = client.actScript;
      let saved = -1;
      client.actScript = async (call) => { saved = (await query("SELECT 1 FROM label_backups WHERE action_id = $1", [add.id])).rows.length; return write(call); };
      expect((await run(add.id)).statusCode).toBe(200);
      expect(saved).toBe(1);
    });

    it("starts no other label change while a timed-out write is still in flight", async () => {
      const first = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      const second = await created({ action: "label.add", thread_id: "g-nang", params: { label_id: 2, replace: true } });
      const write = client.actScript;
      let release = (): void => undefined;
      client.actScript = async (call) => { await new Promise<void>((resolve) => { release = resolve; }); return write(call); };
      const service = new ActionService(database.pool, () => client, process.env, 20);
      const read = (call: ZaloReadCall) => client.read(call);
      const codes: string[] = [];
      for (const id of [first.id, second.id]) codes.push(await service.run(id, "bot", read).then(() => "done", (error: Error) => error.name));
      expect(codes).toEqual(["ActionFailedError", "ActionLabelsBusyError"]);
      expect([await statusOf(first.id), await statusOf(second.id)]).toEqual(["failed", "draft"]);
      release();
      await vi.waitFor(() => expect(chatsOf(2)).toEqual(["gg-bep"]));
      client.actScript = write;
      expect((await service.run(second.id, "bot", read)).status).toBe("done");
      expect([...chatsOf(2) ?? []].sort()).toEqual(["gg-bep", "gg-nang"]);
    });

    it("reads back when Zalo's answer cannot be parsed, instead of saying Zalo refused", async () => {
      const write = client.actScript;
      const applied = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      client.actScript = async (call) => { await write(call); throw new SyntaxError("bad json"); };
      expect((await run(applied.id)).json<Action>()).toMatchObject({ status: "done", result: { changed: true } });
      const lost = await created({ action: "label.remove", thread_id: "g-bep", params: { label_id: 2 } });
      client.actScript = async () => { throw new SyntaxError("bad json"); };
      expect((await run(lost.id)).json<{ item: Action }>().item.error).toBe("labels_mismatch");
      const refused = await created({ action: "label.remove", thread_id: "g-bep", params: { label_id: 2 } });
      client.actScript = async () => { throw Object.assign(new Error("no"), { code: 114 }); };
      const response = await run(refused.id);
      expect([codeOf(response), response.json<{ item: Action }>().item.error]).toEqual(["action_failed", "zalo_114"]);
    });

    it("clears saved label sets after 30 days", async () => {
      const add = await created({ action: "label.add", thread_id: "g-bep", params: { label_id: 2 } });
      await run(add.id);
      await query("INSERT INTO label_backups (action_id,label_data,version,created_at) VALUES ($1,'[]',1,now() - interval '31 days')", [add.id]);
      expect(await new ActionService(database.pool, () => client).clearLabelBackups()).toBe(1);
      expect((await query("SELECT 1 FROM label_backups")).rows).toHaveLength(1);
    });
  });

  it("calls Zalo once when two runs arrive together", async () => {
    const action = await created({ action: "conversation.pin", thread_id: "g-bep" });
    const statuses = (await Promise.all([run(action.id), run(action.id), run(action.id)])).map((response) => response.statusCode).sort();
    expect(statuses).toEqual([200, 409, 409]);
    expect(client.acts).toHaveLength(1);
  });

  it("says the result is unknown after a timeout, and does not run again", async () => {
    const action = await created({ action: "conversation.pin", thread_id: "g-bep" });
    client.actScript = () => new Promise(() => undefined);
    const service = new ActionService(database.pool, () => client, process.env, 20);
    const error = await service.run(action.id, "bot", async () => null).then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(ActionFailedError);
    expect(error).toMatchObject({ unknown: true, item: { status: "failed", error: "timeout_unknown" } });
    expect((await run(action.id)).statusCode).toBe(409);
    const network = await created({ action: "conversation.pin", thread_id: "g-bep" });
    client.actScript = async () => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); };
    const response = await run(network.id);
    expect([response.statusCode, codeOf(response)]).toEqual([502, "result_unknown"]);
  });

  it("closes actions interrupted by a crash without running them, and leaves fresh ones alone", async () => {
    await query(`INSERT INTO zalo_actions (thread_id,action,status,approved_at) VALUES
      ('g-bep','conversation.pin','approved',now() - interval '11 minutes'),('g-bep','conversation.pin','approved',now())`);
    expect(await new ActionService(database.pool, () => client).closeInterrupted()).toBe(1);
    expect((await query("SELECT status, error FROM zalo_actions ORDER BY id")).rows).toEqual([{ status: "failed", error: "interrupted_unknown" }, { status: "approved", error: null }]);
    expect(client.acts).toEqual([]);
  });

  it("caps open drafts per key and actions per day", async () => {
    const action = await created({ action: "conversation.pin", thread_id: "g-bep" });
    await query("INSERT INTO zalo_actions (thread_id,action,created_by) SELECT 'g-bep','conversation.pin','bot' FROM generate_series(1,99)");
    const full = await create({ action: "conversation.pin", thread_id: "g-bep" });
    expect([full.statusCode, codeOf(full)]).toEqual([429, "too_many_drafts"]);
    expect((await create({ action: "conversation.pin", thread_id: "g-bep" }, keys.bep)).statusCode).toBe(201);
    await query("INSERT INTO zalo_actions (thread_id,action,status,approved_at) SELECT 'g-bep','conversation.pin','done',now() - interval '2 hours' FROM generate_series(1,200)");
    const limited = await run(action.id);
    expect([limited.statusCode, codeOf(limited)]).toEqual([429, "rate_limited"]);
    expect(client.acts).toEqual([]);
  });

  it("does not let a scoped key reject or list actions of another chat", async () => {
    const outside = await created({ action: "conversation.pin", thread_id: "g-nang" });
    expect((await call("POST", `/v1/actions/${outside.id}/reject`, undefined, keys.bep)).statusCode).toBe(404);
    expect((await call("GET", "/v1/actions?thread_id=g-nang", undefined, keys.bep)).json()).toEqual({ data: [] });
    expect(await statusOf(outside.id)).toBe("draft");
  });

  it("never passes Zalo's own error text to the caller or the log", async () => {
    const lines: string[] = [];
    const spies = (["log", "warn", "error", "info"] as const).map((name) => vi.spyOn(console, name).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }));
    const action = await created({ action: "note.create", thread_id: "g-bep", params: { text: "chữ riêng tư" } });
    client.actScript = async () => { throw new Error("Zalo từ chối: bí mật"); };
    const response = await run(action.id);
    spies.forEach((spy) => spy.mockRestore());
    expect(response.statusCode).toBe(502);
    expect(response.body).not.toContain("bí mật");
    expect(lines.join("\n")).toContain("zalo action failed");
    expect(lines.join("\n")).not.toMatch(/bí mật|chữ riêng tư/);
  });

  it("rejects a draft action, after which it cannot run", async () => {
    const action = await created({ action: "conversation.mark_unread", thread_id: "u-khach" }, keys.bep);
    expect((await call("POST", `/v1/actions/${action.id}/reject`, undefined, keys.bep)).json<Action>().status).toBe("rejected");
    expect((await run(action.id, keys.bep)).statusCode).toBe(409);
    expect(client.acts).toEqual([]);
  });
});
