// Thu hồi, xoá một hay nhiều tin qua hàng chờ thao tác (spec 2026-12-28).
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MESSAGE_ACTIONS } from "../actions/messages.js";
import { isHeavy } from "../actions/heavy.js";
import { writeKeyOf } from "../actions/checked.js";
import { ActionService } from "../actions/index.js";
import { createKey } from "../admin.js";
import { outcomeText } from "../confirm/outcome.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient, type ZaloActionCall, type ZaloReadCall } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const OWNER = "777", ME = "1";
type Item = { id: string; status: string; error: string | null; result: Record<string, unknown> | null; target: Record<string, unknown> };

describe("message actions", () => {
  it("are all heavy and queue behind an unfinished change in the same chat", () => {
    for (const action of MESSAGE_ACTIONS) {
      expect(isHeavy(action), action).toBe(true);
      expect(writeKeyOf(action, { msg_ids: ["m1"] }, "11")).toBe("messages:11");
    }
  });
});

describe.skipIf(!testDatabaseUrl)("API v1 recall and delete messages", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let group: Record<string, unknown>;
  let clockNow = 1_000_000;
  let sent: { method: string; body: Record<string, unknown> }[] = [];
  const keys = { bot: "", outbox: "", narrow: "" };
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);

  const read = async (call: ZaloReadCall): Promise<unknown> => {
    if (call.name === "getGroupInfo") return { gridInfoMap: { [call.groupId]: group } };
    throw new Error("unexpected read");
  };
  /** Zalo làm theo và listener thấy tin bị thu hồi. */
  const zalo = async (call: ZaloActionCall): Promise<unknown> => {
    if (call.name === "undo" || call.name === "deleteMessageForAll") await query("UPDATE messages SET recalled_at = now() WHERE msg_id = $1", [call.msgId]);
    return { status: 0 };
  };
  const codeError = (code: number) => Object.assign(new Error("no"), { code });
  const call = (method: "GET" | "POST", url: string, payload?: object, key = keys.bot) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const create = (action: string, params: object = {}, thread?: string, key = keys.bot) => call("POST", "/v1/actions", { action, params, ...(thread === undefined ? {} : { thread_id: thread }) }, key);
  const drafted = async (action: string, params: object = {}, thread?: string) => {
    const response = await create(action, params, thread);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Item>();
  };
  const run = (id: string, key = keys.bot) => call("POST", `/v1/actions/${id}/run`, { confirm: true }, key);
  const codeOf = (response: { json: () => unknown }) => (response.json() as { error: { code: string } }).error.code;
  const asked = () => String(sent.filter(({ method }) => method === "sendMessage").at(-1)?.body.text);
  const itemOf = async (id: string) => (await query("SELECT status, error, result FROM zalo_actions WHERE id = $1", [id])).rows[0] as Item;
  const approve = async (id: string, meanwhile: () => void = () => undefined): Promise<Item> => {
    const response = await run(id);
    expect(response.statusCode, response.body).toBe(202);
    meanwhile();
    const markup = sent.filter(({ method }) => method === "sendMessage").at(-1)!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    expect((await call("POST", "/v1/confirmations", { callback_query_id: "1", callback_data: markup.inline_keyboard[0]![0]!.callback_data, user_id: OWNER, chat_id: OWNER })).json()).toMatchObject({ result: "accepted" });
    await vi.waitFor(async () => { expect(["waiting_confirm", "approved"]).not.toContain((await itemOf(id)).status); }, 5000);
    return itemOf(id);
  };
  const go = async (action: string, params: object = {}, thread?: string) => approve((await drafted(action, params, thread)).id);
  const direct = async (action: string, params: object = {}, thread?: string, service = new ActionService(database.pool, () => client, process.env, 1000, 5, 1)) => {
    const item = await drafted(action, params, thread);
    expect((await run(item.id)).statusCode).toBe(202);
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [item.id])).rows[0] as { params_hash: string };
    return service.run(item.id, "bot", read, { paramsHash });
  };

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "message_actions");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('1')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('11',1,'user','Chị Lan'), ('500',1,'group','Bếp'), ('12',1,'user','Trống')");
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canManage: true })).key;
    keys.outbox = (await createKey(database.pool, { name: "outbox", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.narrow = (await createKey(database.pool, { name: "narrow", all: false, tags: [], threadIds: ["500"], canManage: true })).key;
    const telegram = (async (url: string, init: RequestInit) => {
      const method = String(url).split("/").at(-1)!;
      sent.push({ method, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: 5 } : true }));
    }) as unknown as typeof fetch;
    server = buildServer({ pool: database.pool, encryptionKey: Buffer.alloc(32, 7), listenerStatus: () => "connected", zaloClient: () => client, now: () => (clockNow += 600_000),
      zaloReader: () => (what: ZaloReadCall) => client.read(what), confirmFetch: telegram,
      confirm: { channel: "telegram", telegram: { botToken: "1:FAKE", chatId: OWNER, ownerId: OWNER, receive: "relay" } } });
    await server.ready();
  });
  beforeEach(async () => {
    await query("TRUNCATE action_confirmations, label_backups, action_files, zalo_actions, messages RESTART IDENTITY CASCADE");
    await query(`INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,sender_name,ts,msg_type,text,raw) VALUES
      ('a1','ca1','11','11','Chị Lan','2026-12-24T07:00:00Z','webchat','Chào em','{}'), ('a2','ca2','11','1','Tôi','2026-12-24T07:05:00Z','webchat','Nhầm','{}'), ('a3','ca3','11','1','Tôi','2026-12-24T07:06:00Z','chat.photo',NULL,'{}'),
      ('a4',NULL,'11','1','Tôi','2026-12-24T07:07:00Z','webchat','Thiếu mã','{}'),
      ('g1','cg1','500','11','Lan','2026-12-24T18:30:00Z','webchat','Tin rác','{}'), ('g2','cg2','500','12','Bình','2026-12-24T18:31:00Z','webchat','Tin rác 2','{}'), ('g3','cg3','500','1','Tôi','2026-12-24T18:32:00Z','webchat','Của tôi','{}')`);
    sent = [];
    group = { name: "Bếp", creatorId: ME, adminIds: [], memVerList: ["1_0", "11_0", "12_0"], totalMember: 3 };
    client = Object.assign(new FakeZaloClient(), { ownId: ME });
    client.read = read;
    client.actScript = zalo;
    vi.stubEnv("SEND_MODE", "approve");
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => { await server?.close(); await database?.drop(); });

  const both = { msg_ids: ["a3", "a2"] };

  it("recalls several of my messages with one press, listing each one", async () => {
    const item = await drafted("message.recall", both, "11");
    expect(client.acts).toEqual([]);
    expect(await approve(item.id)).toMatchObject({ status: "done", result: { changed: true, verified: true, total: 2, ok: [{ no: 1, msg_id: "a2" }, { no: 2, msg_id: "a3" }], refused: [], unknown: [], skipped: [] } });
    expect(asked()).toContain(["THU HỒI 2 TIN của mình.", "Mọi người trong cuộc chat sẽ không còn thấy.", "1. Của mình, 14:05, 24/12/2026", "> Nhầm", "2. Của mình, 14:06, 24/12/2026", "> (ảnh)"].join("\n"));
    expect(asked()).toContain("Không hoàn tác được.");
    expect(client.acts).toEqual([{ name: "undo", threadId: "11", kind: "user", msgId: "a2", cliMsgId: "ca2" }, { name: "undo", threadId: "11", kind: "user", msgId: "a3", cliMsgId: "ca3" }]);
  });

  it("deletes messages of mine and of others for me only, and says it cannot check", async () => {
    const item = await go("message.delete_for_me", { msg_ids: ["a1", "a2"] }, "11");
    expect(item).toMatchObject({ status: "done", result: { verified: false } });
    expect(outcomeText(item)).toContain("không kiểm lại được");
    expect(asked()).toContain("XOÁ 2 TIN, chỉ mất ở phía mình.\nNgười khác trong cuộc chat vẫn thấy.\n1. Của “Chị Lan”, 14:00, 24/12/2026\n> Chào em\n2. Của mình, 14:05");
    expect(client.acts).toEqual([{ name: "deleteMessageForMe", threadId: "11", kind: "user", msgId: "a1", cliMsgId: "ca1", uidFrom: "11" }, { name: "deleteMessageForMe", threadId: "11", kind: "user", msgId: "a2", cliMsgId: "ca2", uidFrom: "1" }]);
  });

  it("deletes messages of others for the whole group", async () => {
    expect(await go("message.delete_for_all", { msg_ids: ["g1", "g2"] }, "500")).toMatchObject({ status: "done", result: { verified: true } });
    expect(asked()).toContain("XOÁ 2 TIN CỦA NGƯỜI KHÁC cho cả nhóm.\nMọi người trong nhóm sẽ không còn thấy.\n1. Của “Lan”");
    expect(client.acts).toEqual([{ name: "deleteMessageForAll", threadId: "500", msgId: "g1", cliMsgId: "cg1", uidFrom: "11" }, { name: "deleteMessageForAll", threadId: "500", msgId: "g2", cliMsgId: "cg2", uidFrom: "12" }]);
  });

  it("deletes for the whole group only as its owner or deputy, and never the owner's messages as a deputy", async () => {
    const all = (ids: string[], thread = "500") => create("message.delete_for_all", { msg_ids: ids }, thread);
    expect((await all(["a1"], "11")).statusCode).toBe(400);
    expect(codeOf(await all(["g1", "g3"]))).toBe("not_allowed");
    group = { ...group, creatorId: "12", adminIds: [] };
    expect(codeOf(await all(["g1"]))).toBe("not_allowed");
    group = { ...group, adminIds: [ME] };
    expect((await all(["g1"])).statusCode).toBe(201);
    expect(codeOf(await all(["g1", "g2"]))).toBe("not_allowed");
    group = {};
    expect(codeOf(await all(["g1"]))).toBe("not_supported");
    // Mất quyền sau khi xin: không chạy.
    group = { name: "Bếp", creatorId: ME, adminIds: [] };
    const item = await drafted("message.delete_for_all", { msg_ids: ["g1"] }, "500");
    expect(await approve(item.id, () => { group = { ...group, creatorId: "12" }; })).toMatchObject({ status: "draft", error: "target_gone" });
    expect(client.acts).toEqual([]);
  });

  it("refuses the whole request when one message is wrong", async () => {
    const recall = async (ids: unknown, thread = "11", key = keys.bot) => create("message.recall", { msg_ids: ids }, thread, key);
    expect(codeOf(await recall(["a2", "a1"]))).toBe("not_allowed");
    expect(codeOf(await recall(["a2", "a4"]))).toBe("not_supported");
    for (const ids of [["a2", "g3"], ["a2", "x"], ["a2", "a2"], [], Array.from({ length: 21 }, (_, index) => `m${index}`), "a2"]) expect((await recall(ids)).statusCode, JSON.stringify(ids)).toBe(400);
    expect((await create("message.recall", { msg_id: "a2" }, "11")).statusCode).toBe(400);
    expect((await recall(["a2"], "11", keys.outbox)).statusCode).toBe(403);
    expect((await create("message.delete_for_me", { msg_ids: ["a2"] }, "11", keys.outbox)).statusCode).toBe(403);
    expect((await recall(["a2"], "11", keys.narrow)).statusCode).toBe(404);
    await query("UPDATE messages SET recalled_at = now() WHERE msg_id = 'a3'");
    expect((await recall(["a2", "a3"])).statusCode).toBe(400);
    expect(client.acts).toEqual([]);
  });

  it("never runs without the owner, nor when a message changed after the owner was asked", async () => {
    for (const action of MESSAGE_ACTIONS) {
      const [thread, id] = action === "message.recall" ? ["11", "a2"] as const : ["500", "g1"] as const;
      const item = await drafted(action, { msg_ids: [id] }, thread);
      await expect(new ActionService(database.pool, () => client, process.env, 1000, 5, 1).run(item.id, "bot", read), action).rejects.toMatchObject({ name: "ActionNeedsConfirmError" });
    }
    for (const change of ["recalled_at = now()", "text = 'khác'", "sender_uid = '11'", "msg_type = 'chat.photo'"]) {
      const item = await drafted("message.recall", both, "11");
      await run(item.id);
      await query(`UPDATE messages SET ${change} WHERE msg_id = 'a2'`);
      const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [item.id])).rows[0] as { params_hash: string };
      await expect(new ActionService(database.pool, () => client, process.env, 1000, 5, 1).run(item.id, "bot", read, { paramsHash }), change).rejects.toMatchObject({ name: "ActionTargetError" });
      await query("UPDATE messages SET recalled_at = NULL, text = 'Nhầm', sender_uid = '1', msg_type = 'webchat' WHERE msg_id = 'a2'");
    }
    expect(client.acts).toEqual([]);
  });

  it("goes on after a refused message, and tells the owner which ones", async () => {
    client.actScript = async (what) => { if (what.name === "undo" && what.msgId === "a2") throw codeError(-5); return zalo(what); };
    const some = await go("message.recall", both, "11");
    expect(some).toMatchObject({ status: "failed", error: "partial", result: { ok: [{ no: 2, msg_id: "a3" }], refused: [{ no: 1, msg_id: "a2", error: "zalo_-5" }] } });
    expect(outcomeText(some)).toBe("Được 1/2 tin.\nZalo không nhận: tin số 1.");
    client.actScript = async () => { throw codeError(-5); };
    const none = await go("message.recall", { msg_ids: ["a2"] }, "11");
    expect(none).toMatchObject({ status: "failed", error: "refused", result: { changed: false } });
    expect(outcomeText(none)).toBe("Được 0/1 tin.\nZalo không nhận: tin số 1.");
  });

  it("stops when Zalo hangs, and never calls an unclear message done", async () => {
    let release = () => {};
    client.actScript = () => new Promise((resolve) => { release = () => resolve({ status: 0 }); });
    const service = new ActionService(database.pool, () => client, process.env, 20, 5, 1);
    const failure = await direct("message.recall", both, "11", service).then(() => null, (error: { unknown: boolean; item: Item }) => error);
    expect(failure).toMatchObject({ unknown: true, item: { error: "messages_unverified", result: { ok: [], unknown: [{ no: 1 }], skipped: [{ no: 2 }] } } });
    expect(outcomeText(failure!.item)).toBe("Được 0/2 tin.\nChưa rõ: tin số 1.\nChưa thử: tin số 2.\nMở Zalo xem trước khi làm lại.");
    expect(client.acts).toHaveLength(1);
    // Lần ghi còn treo: không làm thêm gì trong cùng cuộc chat.
    await expect(direct("message.delete_for_me", { msg_ids: ["a1"] }, "11", service)).rejects.toMatchObject({ name: "ActionEarlierWriteError" });
    release();
    client.actScript = async () => ({ status: 1 });
    await expect(direct("message.recall", { msg_ids: ["a2"] }, "11")).rejects.toMatchObject({ unknown: true, item: { error: "messages_unverified" } });
    client.actScript = async () => { throw new Error("bad body"); };
    await expect(direct("message.delete_for_me", { msg_ids: ["a2"] }, "11")).rejects.toMatchObject({ unknown: true });
    // Câu trả lời hỏng nhưng listener đã thấy tin bị thu hồi: xong thật.
    client.actScript = async (what) => { await zalo(what); throw new Error("bad body"); };
    expect(await direct("message.recall", { msg_ids: ["a2"] }, "11")).toMatchObject({ status: "done", result: { verified: true } });
  });

  it("fits twenty long messages in one confirmation, marks what is cut, and cannot be tricked into a fake line", async () => {
    await query("INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,sender_name,ts,msg_type,text,raw) SELECT 'l'||n, 'cl'||n, '11', '11', E'Lan\\n2. Của mình', now(), 'webchat', repeat(E'dòng\\n\\n\\n', 400), '{}' FROM generate_series(1,20) n");
    const ids = Array.from({ length: 20 }, (_, index) => `l${index + 1}`);
    const item = await drafted("message.delete_for_me", { msg_ids: ids }, "11");
    expect((await run(item.id)).statusCode).toBe(202);
    const lines = asked().split("\n");
    expect(lines.filter((line) => /^\d+\. Của “Lan 2\. Của mình”, /.test(line))).toHaveLength(20);
    expect(lines.filter((line) => /^> dòng .*…$/.test(line))).toHaveLength(20);
    expect(asked()).toContain("Tin có dấu … có thể còn dài hơn, cả tin sẽ bị gỡ.");
  });

  it("stops showing the text of a message once it is recalled or gone", async () => {
    const item = await drafted("message.delete_for_me", { msg_ids: ["a1", "a2", "a3"] }, "11");
    expect(item.target).toMatchObject({ kind: "messages", items: [{ msg_id: "a1", text: "Chào em", recalled: false }, { text: "Nhầm", mine: true }, { text: null, type: "chat.photo", recalled: false }] });
    await query("UPDATE messages SET recalled_at = now() WHERE msg_id = 'a1'");
    await query("DELETE FROM messages WHERE msg_id = 'a2'");
    const seen = (await call("GET", `/v1/actions/${item.id}`)).json<Item>();
    expect(seen.target).toMatchObject({ items: [{ msg_id: "a1", text: null, recalled: true }, { msg_id: "a2", text: null, recalled: true }, { msg_id: "a3", recalled: false }] });
    expect((await call("GET", "/v1/actions")).body).not.toContain("Chào em");
  });
});
