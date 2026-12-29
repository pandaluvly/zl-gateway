// Bạn bè qua hàng chờ thao tác (spec 2026-12-24 B4 §5).
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HEAVY_FRIEND_ACTIONS } from "../actions/friends.js";
import { isHeavy } from "../actions/heavy.js";
import { ActionService } from "../actions/index.js";
import { createKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { outcomeText } from "../confirm/outcome.js";
import { FakeZaloClient, type ZaloActionCall, type ZaloReadCall } from "../zalo/client.js";
import { parseReceived } from "../zalo/friendRequests.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const OWNER = "777", ME = "1", LAN = "11", BA = "12", STRANGER = "99";
type Item = { id: string; status: string; error: string | null; result: Record<string, unknown> | null; target: Record<string, unknown> };
const invite = (uid: string, recommType = 2) => ({ recommItemType: 1, dataInfo: { userId: uid, displayName: `Zalo ${uid}`, zaloName: `Z${uid}`, phoneNumber: "0900000000", dob: 5, recommType, recommTime: 1_798_000_000_000, recommInfo: { message: "Chào bạn" } } });

describe("friend actions", () => {
  it("are heavy, except the alias", () => {
    for (const action of HEAVY_FRIEND_ACTIONS) expect(isHeavy(action), action).toBe(true);
    expect([isHeavy("friend.set_alias"), isHeavy("friend.remove_alias")]).toEqual([false, false]);
  });
  it("keep only real requests, without phone number or birthday", () => {
    expect(parseReceived({ recommItems: [invite(LAN), invite(BA, 1)] })).toEqual([{ uid: LAN, display_name: "Zalo 11", zalo_name: "Z11", message: "Chào bạn", sent_at: "2026-12-23T04:26:40.000Z" }]);
    expect(parseReceived({})).toBeNull();
  });
});

describe.skipIf(!testDatabaseUrl)("API v1 friend actions", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let zaloState: { friends: string[]; sent: string[]; received: string[]; blocked: string[] | null; alias: Record<string, string> };
  let clockNow = 1_000_000;
  let sent: { method: string; body: Record<string, unknown> }[] = [];
  const keys = { bot: "", outbox: "", narrow: "" };
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);

  const read = async (call: ZaloReadCall): Promise<unknown> => {
    switch (call.name) {
      case "getFriendRequestStatus": return { is_friend: zaloState.friends.includes(call.uid) ? 1 : 0, is_requested: 0, is_requesting: 0 };
      case "getSentFriendRequest": return Object.fromEntries(zaloState.sent.map((uid) => [uid, { userId: uid, displayName: `Zalo ${uid}` }]));
      case "getFriendRecommendations": return { recommItems: [...zaloState.received.map((uid) => invite(uid)), invite("55", 1)] };
      case "getUserInfo": return { changed_profiles: { [`${call.uid}_0`]: { userId: call.uid, ...(zaloState.blocked ? { isBlocked: zaloState.blocked.includes(call.uid) ? 1 : 0 } : {}) } } };
      case "getAliasList": return { items: Object.entries(zaloState.alias).map(([userId, alias]) => ({ userId, alias })) };
      default: throw new Error("unexpected read");
    }
  };
  const zalo = async (call: ZaloActionCall): Promise<unknown> => {
    if (!("uid" in call)) throw new Error("unexpected call");
    const { uid } = call, without = (list: string[]) => list.filter((id) => id !== uid);
    switch (call.name) {
      case "sendFriendRequest": zaloState.sent.push(uid); break;
      case "undoFriendRequest": zaloState.sent = without(zaloState.sent); break;
      case "acceptFriendRequest": zaloState.received = without(zaloState.received); zaloState.friends.push(uid); break;
      case "rejectFriendRequest": zaloState.received = without(zaloState.received); break;
      case "removeFriend": zaloState.friends = without(zaloState.friends); break;
      case "blockUser": zaloState.blocked?.push(uid); break;
      case "unblockUser": if (zaloState.blocked) zaloState.blocked = without(zaloState.blocked); break;
      case "changeFriendAlias": zaloState.alias[uid] = call.alias; break;
      case "removeFriendAlias": delete zaloState.alias[uid]; break;
    }
    return "";
  };
  const call = (method: "GET" | "POST", url: string, payload?: object, key = keys.bot) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const create = (action: string, params: object, key = keys.bot) => call("POST", "/v1/actions", { action, params }, key);
  const drafted = async (action: string, params: object, key = keys.bot) => {
    const response = await create(action, params, key);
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
  const go = async (action: string, params: object) => approve((await drafted(action, params)).id);
  const direct = async (action: string, params: object, service = new ActionService(database.pool, () => client, process.env, 1000, 5)) => {
    const item = await drafted(action, params);
    expect((await run(item.id)).statusCode).toBe(202);
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [item.id])).rows[0] as { params_hash: string };
    return service.run(item.id, "bot", read, { paramsHash });
  };

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "friend_actions");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('1')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('11',1,'user','Chị Lan'), ('500',1,'group','Bếp')");
    await query("INSERT INTO people (uid, display_name) VALUES ('1','Chủ'), ('11','Lan'), ('12',E'Ba\\nNơi: giả')");
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canManage: true })).key;
    keys.outbox = (await createKey(database.pool, { name: "outbox", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.narrow = (await createKey(database.pool, { name: "narrow", all: false, tags: [], threadIds: ["500", "11"], canManage: true })).key;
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
    await query("TRUNCATE action_confirmations, label_backups, action_files, zalo_actions RESTART IDENTITY");
    sent = [];
    zaloState = { friends: [LAN], sent: [], received: [], blocked: [], alias: {} };
    client = Object.assign(new FakeZaloClient(), { ownId: ME });
    client.read = read;
    client.actScript = zalo;
    vi.stubEnv("SEND_MODE", "approve");
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => { await server?.close(); await database?.drop(); });

  it("sends a request with the whole note shown, then cancels it", async () => {
    expect(await go("friend.request", { uid: BA, text: "Chào anh.\nNơi: giả" })).toMatchObject({ status: "done", result: { changed: true } });
    expect(asked()).toContain("Gửi lời mời kết bạn tới:\n- Ba Nơi: giả (mã …12)\nLời nhắn:\n> Chào anh.\n> Nơi: giả\n\nNơi: cả tài khoản");
    expect(client.acts).toEqual([{ name: "sendFriendRequest", uid: BA, text: "Chào anh.\nNơi: giả" }]);
    expect(codeOf(await create("friend.request", { uid: BA, text: "x" }))).toBe("nothing_to_do");
    expect((await go("friend.cancel_request", { uid: BA })).status).toBe("done");
    expect(zaloState.sent).toEqual([]);
    expect(codeOf(await create("friend.cancel_request", { uid: BA }))).toBe("nothing_to_do");
  });

  it("accepts and rejects only people who asked, known to the gateway or not", async () => {
    expect((await create("friend.accept", { uid: BA })).statusCode).toBe(400);
    zaloState.received = [STRANGER, BA];
    expect(codeOf(await create("friend.request", { uid: BA, text: "x" }))).toBe("not_allowed");
    expect((await go("friend.accept", { uid: STRANGER })).status).toBe("done");
    expect(asked()).toContain("- Zalo 99 (mã …99)\nGateway chưa biết người này");
    expect((await go("friend.reject", { uid: BA })).status).toBe("done");
    expect(asked()).toContain("Không hoàn tác được.");
    expect(zaloState).toMatchObject({ friends: [LAN, STRANGER], received: [] });
  });

  it("removes, blocks and unblocks, and says so when Zalo does not show the block", async () => {
    expect((await go("friend.block", { uid: LAN })).result).toEqual({ changed: true, verified: false });
    expect(zaloState.blocked).toEqual([LAN]);
    expect((await go("friend.unblock", { uid: LAN })).result).toEqual({ changed: true, verified: false });
    zaloState.blocked = null;
    expect(await direct("friend.block", { uid: LAN })).toMatchObject({ status: "done", result: { verified: false } });
    expect(await go("friend.hide_feed", { uid: LAN })).toMatchObject({ status: "done", result: { verified: false } });
    expect(client.acts.at(-1)).toEqual({ name: "blockViewFeed", uid: LAN, hide: true });
    expect((await go("friend.remove", { uid: LAN })).status).toBe("done");
    expect(zaloState.friends).toEqual([]);
    expect(codeOf(await create("friend.show_feed", { uid: LAN }))).toBe("not_allowed");
  });

  it("changes an alias at once, without asking, and checks it", async () => {
    const set = await run((await drafted("friend.set_alias", { uid: LAN, alias: " Lan  bếp " }, keys.outbox)).id, keys.outbox);
    expect([set.statusCode, set.json<Item>().result]).toEqual([200, { changed: true }]);
    expect(zaloState.alias).toEqual({ [LAN]: "Lan bếp" });
    expect(codeOf(await create("friend.set_alias", { uid: LAN, alias: "Lan bếp" }))).toBe("nothing_to_do");
    const removal = await drafted("friend.remove_alias", { uid: LAN }, keys.outbox);
    expect(removal.target).toMatchObject({ state: { alias: "Lan bếp" } });
    expect((await run(removal.id, keys.outbox)).statusCode).toBe(200);
    expect(zaloState.alias).toEqual({});
    expect(codeOf(await create("friend.set_alias", { uid: BA, alias: "x" }))).toBe("not_allowed");
    client.actScript = async () => { throw Object.assign(new Error("no"), { code: 114 }); };
    expect(codeOf(await run((await drafted("friend.set_alias", { uid: LAN, alias: "x" })).id))).toBe("action_failed");
    expect(sent).toEqual([]);
  });

  it("refuses strangers, the owner, and keys without the right", async () => {
    for (const action of ["friend.remove", "friend.block", "friend.hide_feed"]) {
      expect((await create(action, { uid: STRANGER })).statusCode, action).toBe(400);
      expect((await create(action, { uid: ME })).statusCode, action).toBe(400);
      expect((await create(action, { uid: LAN }, keys.narrow)).statusCode, action).toBe(403);
      expect((await create(action, { uid: LAN }, keys.outbox)).statusCode, action).toBe(403);
    }
    expect((await create("friend.set_alias", { uid: LAN, alias: "x" }, keys.narrow)).statusCode).toBe(403);
    expect((await create("friend.request", { uid: BA, text: "x".repeat(151) })).statusCode).toBe(400);
    expect((await create("friend.request", { uid: BA, text: "a\u200Bb" })).statusCode).toBe(400);
    expect((await call("GET", "/v1/friends/received-requests", undefined, keys.narrow)).statusCode).toBe(403);
    zaloState.received = [BA];
    const listed = await call("GET", "/v1/friends/received-requests");
    expect(listed.json<{ data: { uid: string }[] }>().data.map((item) => item.uid)).toEqual([BA]);
    expect(listed.body).not.toContain("0900000000");
  });

  it("does not run when things changed while the owner was deciding", async () => {
    const cancel = async () => { zaloState = { ...zaloState, friends: [LAN], sent: [BA], received: [] }; return (await drafted("friend.cancel_request", { uid: BA })).id; };
    // Họ vừa nhận lời: huỷ không còn nghĩa.
    expect(await approve(await cancel(), () => { zaloState.sent = []; zaloState.friends.push(BA); })).toMatchObject({ status: "draft", error: "target_gone" });
    zaloState = { ...zaloState, friends: [LAN], sent: [], received: [] };
    expect(await approve((await drafted("friend.request", { uid: BA, text: "x" })).id, () => { zaloState.received = [BA]; })).toMatchObject({ status: "draft", error: "target_gone" });
    expect(await approve((await drafted("friend.remove", { uid: LAN })).id, () => { zaloState.friends = []; })).toMatchObject({ status: "done", result: { changed: false } });
    expect(client.acts).toEqual([]);
  });

  it("holds later changes to the same person while one is still hanging", async () => {
    const service = new ActionService(database.pool, () => client, process.env, 50, 5);
    let land = (): void => undefined;
    client.actScript = (action) => { client.actScript = zalo; return new Promise((resolve) => { land = () => resolve(zalo(action)); }); };
    await expect(direct("friend.block", { uid: LAN }, service)).rejects.toMatchObject({ unknown: true, item: { error: "timeout_unknown" } });
    await expect(direct("friend.unblock", { uid: LAN }, service)).rejects.toMatchObject({ name: "ActionEarlierWriteError" });
    land();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await direct("friend.unblock", { uid: LAN }, service)).toMatchObject({ status: "done" });
  });

  it("does not call it done when the write broke and nothing can be checked", async () => {
    client.actScript = async () => { throw new Error("Request failed with status code 500"); };
    for (const action of ["friend.hide_feed", "friend.show_feed", "friend.block", "friend.unblock"]) {
      await expect(direct(action, { uid: LAN }), action).rejects.toMatchObject({ unknown: true, item: { error: "friend_unverified" } });
    }
    // Lệnh lỗi sau khi Zalo đã làm: đọc lại thấy đúng thì là xong.
    client.actScript = async (action) => { await zalo(action); throw new Error("bad body"); };
    expect(await direct("friend.remove", { uid: LAN })).toMatchObject({ status: "done" });
  });

  it("does not call it done when Zalo cannot be read afterwards", async () => {
    let written = false;
    client.actScript = async (action) => { written = true; return zalo(action); };
    client.read = async (what) => { if (written) throw new Error("no answer"); return read(what); };
    const item = await drafted("friend.remove", { uid: LAN });
    expect((await run(item.id)).statusCode).toBe(202);
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [item.id])).rows[0] as { params_hash: string };
    await expect(new ActionService(database.pool, () => client, process.env, 1000, 5).run(item.id, "bot", client.read, { paramsHash })).rejects.toMatchObject({ item: { error: "friend_unverified" } });
  });

  it("says so when a request made them friends, and trusts a clear refusal", async () => {
    client.actScript = async () => { zaloState.friends.push(BA); throw Object.assign(new Error("already asked"), { code: 222 }); };
    const failed = await direct("friend.request", { uid: BA, text: "x" }).catch((error: { item: Item }) => error.item) as Item;
    expect(failed).toMatchObject({ status: "failed", error: "friend_mismatch", result: { friend: true } });
    expect(outcomeText(failed)).toContain("Hai bên đã thành bạn");
    zaloState.friends = [LAN];
    // Mã 222 mà không thấy thành bạn, cũng không thấy lời mời.
    client.actScript = async () => { throw Object.assign(new Error("already asked"), { code: 222 }); };
    const unclear = await direct("friend.request", { uid: BA, text: "x" }).catch((error: { item: Item }) => error.item) as Item;
    expect(outcomeText(unclear)).toContain("Chưa rõ kết quả");
    client.actScript = async () => { throw Object.assign(new Error("blocked you"), { code: 215 }); };
    await expect(direct("friend.request", { uid: BA, text: "x" })).rejects.toMatchObject({ unknown: false, item: { error: "zalo_215" } });
  });

  it("does not guess from a list it cannot read, and does not remove someone without a name", async () => {
    client.read = async (what) => what.name === "getFriendRecommendations" ? { recommItems: [{ dataInfo: { userId: BA } }] } : read(what);
    expect(codeOf(await create("friend.reject", { uid: BA }))).toBe("not_supported");
    client.read = read;
    await query("INSERT INTO people (uid) VALUES ('13') ON CONFLICT DO NOTHING");
    zaloState.friends.push("13");
    for (const action of ["friend.remove", "friend.block"]) expect(codeOf(await create(action, { uid: "13" })), action).toBe("not_supported");
  });

  it("hides existing drafts from a narrow key, and runs two aliases one after the other", async () => {
    const heavy = await drafted("friend.remove", { uid: LAN });
    expect((await call("GET", `/v1/actions/${heavy.id}`, undefined, keys.narrow)).statusCode).toBe(404);
    expect((await run(heavy.id, keys.narrow)).statusCode).toBe(404);
    expect((await call("GET", "/v1/actions", undefined, keys.narrow)).body).not.toContain("friend.remove");
    const [one, two] = [await drafted("friend.set_alias", { uid: LAN, alias: "Một" }), await drafted("friend.set_alias", { uid: LAN, alias: "Hai" })];
    const codes = (await Promise.all([run(one.id), run(two.id)])).map((response) => response.statusCode);
    expect(codes.sort()).toEqual([200, 409]);
    expect(client.acts).toHaveLength(1);
  });

  it("does not call it done when Zalo shows otherwise", async () => {
    client.actScript = async () => "";
    for (const [action, params] of [["friend.remove", { uid: LAN }], ["friend.request", { uid: BA, text: "x" }]] as const) {
      await expect(direct(action, params), action).rejects.toMatchObject({ unknown: true, item: { error: "friend_mismatch" } });
    }
    // Từ chối mà người đó đã thành bạn từ nơi khác.
    zaloState.received = [BA];
    client.actScript = async () => { zaloState.received = []; zaloState.friends.push(BA); return ""; };
    await expect(direct("friend.reject", { uid: BA })).rejects.toMatchObject({ item: { error: "friend_mismatch" } });
  });
});
