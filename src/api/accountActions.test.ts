// Hội thoại và hồ sơ qua hàng chờ thao tác (spec 2026-12-24 B4 §6).
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_ACTIONS } from "../actions/account.js";
import { isHeavy } from "../actions/heavy.js";
import { writeKeyOf } from "../actions/checked.js";
import { ActionService } from "../actions/index.js";
import { createKey } from "../admin.js";
import { outcomeText } from "../confirm/outcome.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient, type ZaloActionCall, type ZaloReadCall } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const OWNER = "777", ME = "1", DAY = 86_400_000;
type Item = { id: string; status: string; error: string | null; result: Record<string, unknown> | null; target: Record<string, unknown> };

describe("account actions", () => {
  it("are all heavy", () => { for (const action of ACCOUNT_ACTIONS) expect(isHeavy(action), action).toBe(true); });
  it("never share the profile lock with a chat", () => {
    expect(writeKeyOf("profile.bio", {}, "11")).toBe("profile");
    expect(writeKeyOf("conversation.delete", {}, "11")).toBe("conversation:11");
    expect(writeKeyOf("message.recall", { msg_id: "m2" }, "11")).toBe("message:m2");
  });
});

describe.skipIf(!testDatabaseUrl)("API v1 chat and profile actions", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let profile: Record<string, unknown>;
  let settings: Record<string, unknown>;
  let convers: Record<string, unknown>[];
  let clockNow = 1_000_000;
  let sent: { method: string; body: Record<string, unknown> }[] = [];
  const keys = { bot: "", outbox: "", narrow: "" };
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);

  const read = async (call: ZaloReadCall): Promise<unknown> => {
    switch (call.name) {
      case "fetchAccountInfo": return { profile };
      case "getSettings": return settings;
      case "getAutoDeleteChat": return { convers };
      default: throw new Error("unexpected read");
    }
  };
  const zalo = async (call: ZaloActionCall): Promise<unknown> => {
    switch (call.name) {
      case "deleteChat": return { status: 0 };
      case "undo": await query("UPDATE messages SET recalled_at = now() WHERE msg_id = $1", [call.msgId]); return { status: 0 };
      case "updateAutoDeleteChat": convers = [...convers.filter((item) => item.destId !== call.threadId), { destId: call.threadId, isGroup: call.kind === "group", ttl: call.ttlMs, createdAt: 1 }]; return "";
      case "updateProfile": profile = { ...profile, zaloName: call.profileName, sdob: call.birthday.split("-").reverse().join("/"), gender: call.gender }; return "";
      case "updateProfileBio": profile = { ...profile, status: call.text }; return "";
      case "updateShowOnline": settings = { ...settings, show_online_status: call.show ? 1 : 0 }; return "";
      default: throw new Error("unexpected call");
    }
  };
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
  const direct = async (action: string, params: object = {}, thread?: string, service = new ActionService(database.pool, () => client, process.env, 1000, 5)) => {
    const item = await drafted(action, params, thread);
    expect((await run(item.id)).statusCode).toBe(202);
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [item.id])).rows[0] as { params_hash: string };
    return service.run(item.id, "bot", read, { paramsHash });
  };

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "account_actions");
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
    await query("TRUNCATE action_confirmations, label_backups, zalo_actions, messages RESTART IDENTITY CASCADE");
    await query(`INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,ts,raw) VALUES
      ('m1','c1','11','11','2026-12-24T07:00:00Z','{}'), ('m2','c2','11','1','2026-12-24T07:05:00Z','{}'), ('m3',NULL,'11','11','2026-12-24T07:06:00Z','{}'), ('g1','cg1','500','11','2026-12-24T18:30:00Z','{}')`);
    sent = [];
    profile = { zaloName: "Tên Cũ", displayName: "Tên Cũ", sdob: "09/03/1990", gender: 0, status: "Xin chào", bizPkg: { pkgId: 0 } };
    settings = { show_online_status: true, view_birthday: 1 };
    convers = [];
    client = Object.assign(new FakeZaloClient(), { ownId: ME });
    client.read = read;
    client.actScript = zalo;
    vi.stubEnv("SEND_MODE", "approve");
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => { await server?.close(); await database?.drop(); });

  it("deletes a chat only up to the message the owner was told about", async () => {
    const item = await drafted("conversation.delete", {}, "11");
    // Tin tới trước lúc xin thì nằm trong tin xác nhận; tin tới sau thì không bị xoá theo.
    await query("INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,ts,raw) VALUES ('m4','c4','11','11','2026-12-24T18:05:00Z','{}')");
    const response = await run(item.id);
    expect(response.statusCode, response.body).toBe(202);
    expect(asked()).toContain("XOÁ CUỘC CHAT ở phía mình.\nXoá tới tin lúc 01:05, 25/12/2026.\nNgười khác trong cuộc chat vẫn còn tin.");
    expect(asked()).toContain("Không hoàn tác được.");
    expect(asked()).toContain("Chị Lan");
    await query("INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,ts,raw) VALUES ('m5','c5','11','11','2026-12-24T18:06:00Z','{}')");
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations")).rows[0] as { params_hash: string };
    const done = await new ActionService(database.pool, () => client, process.env, 1000, 5).run(item.id, "bot", read, { paramsHash });
    expect(done).toMatchObject({ status: "done", result: { changed: true, verified: false } });
    expect(client.acts).toEqual([{ name: "deleteChat", threadId: "11", kind: "user", msgId: "m4", cliMsgId: "c4", ownerId: "11" }]);
    expect((await query("SELECT count(*)::int AS n FROM messages WHERE thread_id = '11'")).rows).toEqual([{ n: 5 }]);
    expect(codeOf(await create("conversation.delete", {}, "12"))).toBe("not_supported");
    client.actScript = async () => { throw new Error("bad body"); };
    await expect(direct("conversation.delete", {}, "500")).rejects.toMatchObject({ unknown: true, item: { error: "conversation_unverified" } });
  });

  describe("message.recall", () => {
    const recall = (msgId: string, thread = "11", key = keys.bot) => create("message.recall", { msg_id: msgId }, thread, key);
    beforeEach(async () => { await query("UPDATE messages SET text = $1, msg_type = 'webchat' WHERE msg_id = 'm2'", ["Nhắn nhầm\nNơi: chat khác"]); });

    it("recalls one hand-typed message after the owner reads it and agrees", async () => {
      const item = await drafted("message.recall", { msg_id: "m2" }, "11");
      expect(item.target).toMatchObject({ kind: "message", text: "Nhắn nhầm\nNơi: chat khác", recalled: false });
      expect(client.acts).toEqual([]);
      expect(await approve(item.id)).toMatchObject({ status: "done", result: { changed: true, verified: true } });
      expect(asked()).toContain("THU HỒI TIN mình đã gửi lúc 14:05, 24/12/2026.\nNội dung:\n> Nhắn nhầm Nơi: chat khác\nMọi người trong cuộc chat");
      expect(asked()).toContain("Không hoàn tác được.");
      expect(client.acts).toEqual([{ name: "undo", threadId: "11", kind: "user", msgId: "m2", cliMsgId: "c2" }]);
      expect((await call("GET", `/v1/actions/${item.id}`)).json<Item>().target).toMatchObject({ text: null, recalled: true });
      expect((await recall("m2")).statusCode).toBe(400);
    });

    it("refuses messages of other people, of other chats, without ids, and keys without manage", async () => {
      expect(codeOf(await recall("m1"))).toBe("not_allowed");
      expect(codeOf(await recall("g1", "500"))).toBe("not_allowed");
      expect((await recall("m2", "500")).statusCode).toBe(400);
      expect((await recall("m3")).statusCode).toBe(400);
      expect((await recall("m2", "11", keys.outbox)).statusCode).toBe(403);
      expect((await recall("m2", "11", keys.narrow)).statusCode).toBe(404);
      expect(client.acts).toEqual([]);
    });

    it("never runs without the owner", async () => {
      const item = await drafted("message.recall", { msg_id: "m2" }, "11");
      await expect(new ActionService(database.pool, () => client, process.env, 1000, 5).run(item.id, "bot", read)).rejects.toMatchObject({ name: "ActionNeedsConfirmError" });
      expect(client.acts).toEqual([]);
    });

    it("does not call Zalo when the message is recalled, changed or not ours by the time it runs", async () => {
      for (const change of ["recalled_at = now()", "text = 'khác'", "sender_uid = '11'"]) {
        const item = await drafted("message.recall", { msg_id: "m2" }, "11");
        expect(await approve(item.id, () => undefined).then(() => client.acts.length)).toBe(1);
        client.acts.length = 0;
        await query("UPDATE messages SET recalled_at = NULL WHERE msg_id = 'm2'");
        const second = await drafted("message.recall", { msg_id: "m2" }, "11");
        await run(second.id);
        await query(`UPDATE messages SET ${change} WHERE msg_id = 'm2'`);
        const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [second.id])).rows[0] as { params_hash: string };
        await expect(new ActionService(database.pool, () => client, process.env, 1000, 5).run(second.id, "bot", read, { paramsHash }), change).rejects.toMatchObject({ name: "ActionTargetError" });
        expect(client.acts, change).toEqual([]);
        await query("UPDATE messages SET recalled_at = NULL, sender_uid = '1', text = 'x' WHERE msg_id = 'm2'");
      }
    });

    it("says what it knows when Zalo does not report the recall back", async () => {
      client.actScript = async () => ({ status: 0 });
      expect(await direct("message.recall", { msg_id: "m2" }, "11")).toMatchObject({ status: "done", result: { changed: true, verified: false } });
      client.actScript = async () => ({ status: 1 });
      await expect(direct("message.recall", { msg_id: "m2" }, "11")).rejects.toMatchObject({ unknown: true, item: { error: "conversation_unverified" } });
      client.actScript = async () => { throw new Error("bad body"); };
      await expect(direct("message.recall", { msg_id: "m2" }, "11")).rejects.toMatchObject({ unknown: true, item: { error: "conversation_unverified" } });
      client.actScript = async () => { throw Object.assign(new Error("too old"), { code: -5 }); };
      await expect(direct("message.recall", { msg_id: "m2" }, "11")).rejects.toMatchObject({ unknown: false, item: { error: "zalo_-5" } });
    });

    it("shows the kind of a wordless message, cuts a long one, and keeps no text once the message is gone", async () => {
      await query("UPDATE messages SET text = NULL, msg_type = 'chat.photo' WHERE msg_id = 'm2'");
      await run((await drafted("message.recall", { msg_id: "m2" }, "11")).id);
      expect(asked()).toContain("Loại tin: ảnh.");
      await query("UPDATE messages SET text = repeat('a', 5000), msg_type = 'webchat' WHERE msg_id = 'm2'");
      const item = await drafted("message.recall", { msg_id: "m2" }, "11");
      expect((await run(item.id)).statusCode).toBe(202);
      expect(asked()).toContain(`> ${"a".repeat(299)}…\n(Tin có thể còn dài hơn, cả tin sẽ bị gỡ.)\n`);
      // Gộp khoảng trắng làm đoạn đầu ngắn lại: vẫn phải thấy là tin còn dài.
      await query("UPDATE messages SET text = repeat(E'dòng\\n\\n\\n', 400) WHERE msg_id = 'm2'");
      await run((await drafted("message.recall", { msg_id: "m2" }, "11")).id);
      expect(asked()).toMatch(/> dòng dòng [^\n]{250,}…\n\(Tin có thể còn dài hơn/);
      await query("DELETE FROM messages WHERE msg_id = 'm2'");
      expect((await call("GET", `/v1/actions/${item.id}`)).json<Item>().target).toMatchObject({ kind: "own_message", text: null });
    });
  });

  it("does not delete when the agreed message is gone from the gateway", async () => {
    const item = await drafted("conversation.delete", {}, "11");
    expect(await approve(item.id, () => undefined).then(({ status }) => status)).toBe("done");
    const second = await drafted("conversation.delete", {}, "11");
    await run(second.id);
    await query("DELETE FROM messages WHERE msg_id = 'm2'");
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [second.id])).rows[0] as { params_hash: string };
    await expect(new ActionService(database.pool, () => client, process.env, 1000, 5).run(second.id, "bot", read, { paramsHash })).rejects.toMatchObject({ name: "ActionTargetError" });
    expect(client.acts).toHaveLength(1);
  });

  it("sets auto-delete for everyone in the chat and reads it back", async () => {
    // Cuộc chat riêng trùng mã với nhóm thì không được nhầm.
    convers = [{ destId: "500", isGroup: false, ttl: DAY, createdAt: 1 }];
    expect(await go("conversation.auto_delete", { after: "7d" }, "500")).toMatchObject({ status: "done", result: { changed: true } });
    expect(asked()).toContain("TỰ XOÁ TIN sau 7 ngày, ở phía mọi người trong cuộc chat.\nĐang là: tắt.");
    expect(client.acts).toEqual([{ name: "updateAutoDeleteChat", threadId: "500", kind: "group", ttlMs: 7 * DAY }]);
    expect(codeOf(await create("conversation.auto_delete", { after: "7d" }, "500"))).toBe("nothing_to_do");
    expect((await go("conversation.auto_delete", { after: "off" }, "500")).status).toBe("done");
    expect(asked()).toContain("TẮT tự xoá tin.\nĐang là: sau 7 ngày.");
    expect((await create("conversation.auto_delete", { after: "2d" }, "500")).statusCode).toBe(400);
    expect((await create("conversation.auto_delete", { after: "1d" })).statusCode).toBe(400);
    client.actScript = async () => "";
    await expect(direct("conversation.auto_delete", { after: "1d" }, "500")).rejects.toMatchObject({ unknown: true, item: { error: "conversation_mismatch" } });
    convers = null as never;
    expect(codeOf(await create("conversation.auto_delete", { after: "1d" }, "500"))).toBe("not_supported");
  });

  it("changes one part of the profile and sends the others as they are", async () => {
    expect(await go("profile.update", { name: " Tên  Mới " })).toMatchObject({ status: "done", result: { changed: true } });
    expect(asked()).toContain("Đổi hồ sơ Zalo, ai xem hồ sơ cũng thấy.\nTên đang là: “Tên Cũ”\nĐổi tên thành: “Tên Mới”\n\nNơi: cả tài khoản");
    expect(client.acts).toEqual([{ name: "updateProfile", profileName: "Tên Mới", birthday: "1990-03-09", gender: 0 }]);
    expect((await go("profile.update", { birthday: "1991-12-01", gender: "female" })).status).toBe("done");
    expect(asked()).toContain("Ngày sinh: 09/03/1990 → 01/12/1991\nGiới tính: nam → nữ");
    expect(profile).toMatchObject({ zaloName: "Tên Mới", sdob: "01/12/1991", gender: 1, status: "Xin chào" });
    expect(codeOf(await create("profile.update", { gender: "female" }))).toBe("nothing_to_do");
  });

  it("refuses a profile change that could wipe something", async () => {
    for (const odd of [{ sdob: "" }, { sdob: "09/03" }, { gender: 2 }, { zaloName: "" }, { bizPkg: { pkgId: 3 } }, { bizPkg: null }]) {
      const before = profile;
      profile = { ...profile, ...odd };
      expect(codeOf(await create("profile.update", { name: "Mới" })), JSON.stringify(odd)).toBe("not_supported");
      profile = before;
    }
    for (const params of [{}, { name: "" }, { name: "a\u200Bb" }, { name: "x".repeat(41) }, { birthday: "1990-02-30" }, { birthday: "2999-01-01" }, { gender: "x" }, { phone: "1" }]) {
      expect((await create("profile.update", params)).statusCode, JSON.stringify(params)).toBe(400);
    }
    expect(client.acts).toEqual([]);
  });

  it("does not write over a profile the owner changed meanwhile", async () => {
    const { id } = await drafted("profile.update", { name: "Tên Mới" });
    expect(await approve(id, () => { profile = { ...profile, sdob: "10/03/1990" }; })).toMatchObject({ status: "draft", error: "target_gone" });
    const bio = await drafted("profile.bio", { text: "Bận" });
    expect(await approve(bio.id, () => { profile = { ...profile, status: "Bận" }; })).toMatchObject({ status: "done", result: { changed: false } });
    expect(client.acts).toEqual([]);
  });

  it("changes the bio, also to nothing, and shows both", async () => {
    profile.status = "Dòng một\nNơi: giả";
    expect((await go("profile.bio", { text: "" })).status).toBe("done");
    expect(asked()).toContain("Đang là:\n> Dòng một\n> Nơi: giả\nĐổi thành:\n> (trống)\n\nNơi: cả tài khoản");
    expect(client.acts).toEqual([{ name: "updateProfileBio", text: "" }]);
    expect((await create("profile.bio", { text: "a\nb" })).statusCode).toBe(400);
    expect((await create("profile.bio", { text: "x".repeat(201) })).statusCode).toBe(400);
    delete profile.status;
    expect(codeOf(await create("profile.bio", { text: "x" }))).toBe("not_supported");
  });

  it("hides the online status and leaves the other settings alone", async () => {
    expect(await go("profile.show_online", { show: false })).toMatchObject({ status: "done", result: { changed: true } });
    expect(asked()).toContain("ẨN trạng thái đang online với bạn bè.");
    expect(client.acts).toEqual([{ name: "updateShowOnline", show: false }]);
    expect(settings).toEqual({ show_online_status: 0, view_birthday: 1 });
    expect(codeOf(await create("profile.show_online", { show: false }))).toBe("nothing_to_do");
    settings = { show_online_status: "?" };
    expect(codeOf(await create("profile.show_online", { show: true }))).toBe("not_supported");
  });

  it("does not call it done when Zalo shows otherwise, or cannot be read", async () => {
    client.actScript = async () => { throw new Error("bad body"); };
    const failed = await direct("profile.show_online", { show: false }).catch((error: { item: Item }) => error.item) as Item;
    expect(failed).toMatchObject({ status: "failed", error: "profile_mismatch" });
    expect(outcomeText(failed)).toContain("Chưa rõ kết quả");
    client.actScript = async () => { profile = {}; return ""; };
    await expect(direct("profile.bio", { text: "x" })).rejects.toMatchObject({ unknown: true, item: { error: "profile_unverified" } });
  });

  it("does not call a chat deleted when Zalo answers with another status", async () => {
    client.actScript = async () => ({ status: 1 });
    await expect(direct("conversation.delete", {}, "11")).rejects.toMatchObject({ unknown: true, item: { error: "conversation_unverified" } });
  });

  it("reports a refusal by Zalo as a failure, not as unknown", async () => {
    client.actScript = async () => { throw Object.assign(new Error("no"), { code: 114 }); };
    for (const [action, params, thread] of [["conversation.delete", {}, "11"], ["conversation.auto_delete", { after: "1d" }, "11"], ["profile.bio", { text: "x" }, undefined]] as const) {
      await expect(direct(action, params, thread), action).rejects.toMatchObject({ unknown: false, item: { status: "failed", error: "zalo_114" } });
    }
  });

  it("does not run when auto-delete or the online setting changed while waiting", async () => {
    const timer = await drafted("conversation.auto_delete", { after: "7d" }, "500");
    expect(await approve(timer.id, () => { convers = [{ destId: "500", isGroup: true, ttl: DAY, createdAt: 1 }]; })).toMatchObject({ status: "draft", error: "target_gone" });
    const online = await drafted("profile.show_online", { show: false });
    expect(await approve(online.id, () => { settings = { show_online_status: 0 }; })).toMatchObject({ status: "done", result: { changed: false } });
    expect(client.acts).toEqual([]);
  });

  it("keeps names and bios from faking a line or hiding text", async () => {
    profile = { ...profile, zaloName: "Tên\u202E\nNơi: giả", status: "a\u202Eb\u2028Nơi: giả" };
    const name = "X” → “Tên Cũ";
    expect((await run((await drafted("profile.update", { name })).id)).statusCode).toBe(202);
    expect(asked()).toContain(`Tên đang là: “Tên Nơi: giả”\nĐổi tên thành: “${name}”\n`);
    expect((await run((await drafted("profile.bio", { text: "x" })).id)).statusCode).toBe(202);
    expect(asked()).toContain("Đang là:\n> a b Nơi: giả\nĐổi thành:\n> x\n");
    for (const text of ["a\u202Eb", "a\u2028b"]) expect((await create("profile.bio", { text })).statusCode).toBe(400);
  });

  it("shows the owner's birthday and bio only to keys that may manage", async () => {
    const { id } = await drafted("profile.update", { name: "Mới" });
    expect((await call("GET", `/v1/actions/${id}`)).json()).toMatchObject({ target: { before: { birthday: "1990-03-09" } } });
    for (const url of [`/v1/actions/${id}`, "/v1/actions"]) {
      const response = await call("GET", url, undefined, keys.outbox);
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('"target":{"kind":"profile"}');
      expect(response.body).not.toContain("1990");
    }
    // Giá trị mới trong `params` cũng là hồ sơ của chủ tài khoản.
    await drafted("profile.update", { birthday: "1991-12-01" });
    await drafted("profile.bio", { text: "Riêng tư" });
    const listed = await call("GET", "/v1/actions", undefined, keys.outbox);
    expect(listed.body).toContain("profile.bio");
    expect(listed.body).not.toMatch(/1991|Riêng tư/);
    expect((await call("GET", "/v1/actions")).body).toContain("1991-12-01");
  });

  it("holds later changes to a chat while its delete is still hanging, but not other chats", async () => {
    const service = new ActionService(database.pool, () => client, process.env, 50, 5);
    client.actScript = () => new Promise(() => undefined);
    await expect(direct("conversation.delete", {}, "11", service)).rejects.toMatchObject({ item: { error: "timeout_unknown" } });
    await expect(direct("conversation.auto_delete", { after: "1d" }, "11", service)).rejects.toMatchObject({ name: "ActionEarlierWriteError" });
    client.actScript = zalo;
    expect((await direct("conversation.auto_delete", { after: "1d" }, "500", service)).status).toBe("done");
  });

  it("holds later profile changes while one is still hanging", async () => {
    const service = new ActionService(database.pool, () => client, process.env, 50, 5);
    client.actScript = () => new Promise(() => undefined);
    await expect(direct("profile.bio", { text: "Treo" }, undefined, service)).rejects.toMatchObject({ item: { error: "timeout_unknown" } });
    await expect(direct("profile.update", { name: "Mới" }, undefined, service)).rejects.toMatchObject({ name: "ActionEarlierWriteError" });
  });

  it("does nothing without the owner, the manage permission, or the right scope", async () => {
    const drafts: [string, object, string | undefined][] = [["conversation.delete", {}, "11"], ["conversation.auto_delete", { after: "1d" }, "11"], ["profile.update", { name: "x" }, undefined],
      ["profile.bio", { text: "x" }, undefined], ["profile.show_online", { show: false }, undefined]];
    for (const [action, params, thread] of drafts) {
      expect((await create(action, params, thread, keys.outbox)).statusCode, action).toBe(403);
      expect((await create(action, params, thread, keys.narrow)).statusCode, action).toBe(thread ? 404 : 403);
      const { id } = await drafted(action, params, thread);
      expect((await call("GET", `/v1/actions/${id}`, undefined, keys.narrow)).statusCode, action).toBe(404);
      expect((await run(id)).statusCode, action).toBe(202);
    }
    expect((await create("conversation.delete", {}, "500", keys.narrow)).statusCode).toBe(201);
    expect(client.acts).toEqual([]);
  });
});
