// Quản lý nhóm qua hàng chờ thao tác (spec 2026-12-24 B4 §3): việc nào cũng phải có chủ tài khoản đồng ý.
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionNeedsConfirmError, ActionService } from "../actions/index.js";
import { GROUP_ACTIONS } from "../actions/groups.js";
import { isHeavy, oneLine } from "../actions/heavy.js";
import { createKey } from "../admin.js";
import { openConfirmation, PARAMS_HASH_SQL } from "../confirm/store.js";
import { outcomeText } from "../confirm/outcome.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient, type ZaloActionCall, type ZaloReadCall } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const OWNER = "777";
const ME = "1", LAN = "11", BA = "12", TU = "13", HOA = "14", STRANGER = "99";
type Item = { id: string; status: string; error: string | null; result: Record<string, unknown> | null; target: Record<string, unknown> };
type Group = { name: string; owner: string; admins: string[]; members: string[]; pending: string[]; blocked: string[]; link: number; setting: Record<string, number>; total?: number; community?: boolean };
const SETTING = { blockName: 0, signAdminMsg: 1, addMemberOnly: 0, setTopicOnly: 1, enableMsgHistory: 0, joinAppr: 0, lockCreatePost: 0, lockCreatePoll: 0, lockSendMsg: 0, lockViewMember: 0, bannFeature: 0, dirtyMedia: 0, banDuration: 0 };

describe("group actions", () => {
  it("are all heavy", () => { for (const action of GROUP_ACTIONS) expect(isHeavy(action), action).toBe(true); });
  it("tell the owner what was not done or not checked", () => {
    const people = { done: [{ id: LAN, name: "Lan" }], not_done: [{ id: "1234567890", name: null }] };
    expect(outcomeText({ status: "failed", error: "partial", result: people })).toBe("Mới làm được một phần.\nĐược: Lan\nChưa được: mã …567890");
    for (const error of ["group_mismatch", "group_unverified"]) expect(outcomeText({ status: "failed", error, result: people })).toContain("Chưa rõ kết quả");
    expect(outcomeText({ status: "failed", error: "partial", result: { ...people, group_id: "900" } })).toContain("Nhóm đã được tạo, đừng tạo lại.");
    expect(oneLine(`Ba${"\u3164".repeat(9)}\u2800\uFFA0Nơi: x`)).toBe("Ba Nơi: x");
    expect(oneLine("❤️ Bếp")).toBe("❤️ Bếp");
    expect(outcomeText({ status: "failed", error: "group_mismatch", result: { changed: true, different: ["x"], requested_ok: true } })).toContain("Đã đổi đúng mục được yêu cầu");
    expect(outcomeText({ status: "failed", error: "refused", result: people })).toContain("Zalo không nhận");
    expect(outcomeText({ status: "done", error: null, result: { changed: true, verified: false } })).toContain("không kiểm lại được");
  });
});

describe.skipIf(!testDatabaseUrl)("API v1 group actions", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let groups: Record<string, Group>;
  let clockNow = 1_000_000;
  let sent: { method: string; body: Record<string, unknown> }[] = [];
  const keys = { bot: "", outbox: "", narrow: "" };
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);

  const read = async (call: ZaloReadCall): Promise<unknown> => {
    if (call.name === "getAllGroups") return { version: "1", gridVerMap: Object.fromEntries(Object.keys(groups).map((id) => [id, "1"])) };
    if (!("groupId" in call)) throw new Error("unexpected read");
    const group = groups[call.groupId];
    if (!group) return { gridInfoMap: {} };
    const people = (ids: string[]) => ids.map((id) => ({ id, uid: id, dName: `Zalo ${id}`, dpn: `Zalo ${id}` }));
    switch (call.name) {
      case "getGroupInfo": return { gridInfoMap: { [call.groupId]: { name: group.name, type: group.community ? 2 : 1, creatorId: group.owner, adminIds: [...group.admins], memVerList: group.members.map((id) => `${id}_0`), memberIds: [], currentMems: [],
        totalMember: group.total ?? group.members.length, setting: { ...group.setting } } } };
      case "getPendingGroupMembers": return { time: 1, users: group.pending.length > 0 ? people(group.pending) : null };
      case "getGroupBlockedMember": return { blocked_members: people(group.blocked), has_more: 0 };
      case "getGroupLinkDetail": return { enabled: group.link, link: "https://zalo.me/g/bi-mat" };
      default: throw new Error("unexpected read");
    }
  };
  /** Zalo giả: ghi thật vào `groups`. `refuses`: người Zalo không nhận. */
  let refuses: string[] = [];
  const zalo = async (call: ZaloActionCall): Promise<unknown> => {
    if (call.name === "createGroup") {
      groups["900"] = { name: call.groupName, owner: ME, admins: [], members: [ME, ...call.members.filter((id) => !refuses.includes(id))], pending: [], blocked: [], link: 1, setting: { ...SETTING } };
      return { groupId: "900", errorMembers: call.members.filter((id) => refuses.includes(id)) };
    }
    if (!("groupId" in call)) throw new Error("unexpected call");
    const group = groups[call.groupId]!;
    const without = (from: string[], ids: readonly string[]) => from.filter((id) => !ids.includes(id));
    switch (call.name) {
      case "changeGroupName": group.name = call.groupName; return { status: 0 };
      case "updateGroupSettings": if (call.settings.joinAppr !== (group.setting.joinAppr === 1)) group.setting.addMemberOnly = call.settings.joinAppr ? 1 : 0; for (const [field, on] of Object.entries(call.settings)) group.setting[field] = on ? 1 : 0; return "";
      case "addUserToGroup": group.members.push(...without([...call.members], refuses)); return { errorMembers: refuses };
      case "removeUserFromGroup": group.members = without(group.members, without([...call.members], refuses)); return { errorMembers: refuses };
      case "inviteUserToGroup": return { grid_message_map: { [call.groupId]: { error_code: refuses.length > 0 ? 240 : 0 } } };
      case "reviewPendingMembers": group.pending = without(group.pending, call.members); if (call.approve) group.members.push(...call.members); return Object.fromEntries(call.members.map((id) => [id, 0]));
      case "addGroupDeputy": group.admins.push(...call.members); return "";
      case "removeGroupDeputy": group.admins = without(group.admins, call.members); return "";
      case "addGroupBlockedMember": group.blocked.push(...call.members); group.members = without(group.members, call.members); return "";
      case "removeGroupBlockedMember": group.blocked = without(group.blocked, call.members); return "";
      case "enableGroupLink": group.link = 1; return { link: "https://zalo.me/g/bi-mat", enabled: 1 };
      case "disableGroupLink": group.link = 0; return "";
      case "changeGroupOwner": group.owner = call.userId; return { time: 1 };
      case "leaveGroup":
      case "disperseGroup": delete groups[call.groupId]; return "";
      case "upgradeGroupToCommunity": group.community = true; return "";
      default: throw new Error("unexpected call");
    }
  };
  const call = (method: "GET" | "POST", url: string, payload?: object, key = keys.bot) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const create = (action: string, params: object = {}, key = keys.bot, thread: string | null = "500") => call("POST", "/v1/actions", { action, params, ...(thread === null ? {} : { thread_id: thread }) }, key);
  const drafted = async (action: string, params: object = {}, thread: string | null = "500") => {
    const response = await create(action, params, keys.bot, thread);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Item>();
  };
  const codeOf = (response: { json: () => unknown }) => (response.json() as { error: { code: string } }).error.code;
  const asked = () => String(sent.filter(({ method }) => method === "sendMessage").at(-1)?.body.text);
  const itemOf = async (id: string) => (await query("SELECT status, error, result FROM zalo_actions WHERE id = $1", [id])).rows[0] as Item;
  const ask = async (id: string) => {
    const response = await call("POST", `/v1/actions/${id}/run`, { confirm: true });
    expect(response.statusCode, response.body).toBe(202);
  };
  const approve = async (id: string, meanwhile: () => void = () => undefined): Promise<Item> => {
    await ask(id);
    // Việc xảy ra trên Zalo trong lúc chờ chủ tài khoản bấm.
    meanwhile();
    const markup = sent.filter(({ method }) => method === "sendMessage").at(-1)!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const pressed = await call("POST", "/v1/confirmations", { callback_query_id: "1", callback_data: markup.inline_keyboard[0]![0]!.callback_data, user_id: OWNER, chat_id: OWNER });
    expect(pressed.json()).toMatchObject({ result: "accepted" });
    await vi.waitFor(async () => { expect(["waiting_confirm", "approved"]).not.toContain((await itemOf(id)).status); }, 5000);
    return itemOf(id);
  };
  const go = async (action: string, params: object = {}, thread: string | null = "500") => approve((await drafted(action, params, thread)).id);
  /** Chạy thẳng với bản đồng ý lấy từ database, để đặt được giờ chờ ngắn. */
  const direct = async (service: ActionService, action: string, params: object = {}, thread: string | null = "500") => {
    const item = await drafted(action, params, thread);
    await ask(item.id);
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [item.id])).rows[0] as { params_hash: string };
    return service.run(item.id, "bot", read, { paramsHash });
  };
  const quick = (timeoutMs = 1000) => new ActionService(database.pool, () => client, process.env, timeoutMs, 5);

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "group_actions");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('1')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('500',1,'group','Tên cũ trong máy'), ('501',1,'group','Nhóm khác'), ('11',1,'user','Chị Lan')");
    await query("INSERT INTO people (uid, display_name) VALUES ('1','Chủ'), ('11','Lan'), ('12',E'Ba\\nNơi: cả tài khoản'), ('13','Tú'), ('14',NULL)");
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
    await query("TRUNCATE action_confirmations, label_backups, action_files, zalo_actions RESTART IDENTITY");
    sent = [];
    refuses = [];
    groups = { "500": { name: "Nhóm bếp", owner: ME, admins: [TU], members: [ME, BA, TU], pending: [HOA], blocked: [], link: 0, setting: { ...SETTING } } };
    client = Object.assign(new FakeZaloClient(), { ownId: ME });
    client.read = read;
    client.actScript = zalo;
    vi.stubEnv("SEND_MODE", "approve");
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => { await server?.close(); await database?.drop(); });

  it("creates a group, reports the new id, and never stores the link", async () => {
    const done = await go("group.create", { name: " Thử gateway ", uids: [LAN, BA] }, null);
    expect(asked().split("\n")).toEqual(["Cần xác nhận việc số 1", "", "Tạo nhóm mới tên “Thử gateway”, thêm 2 người:", "- Chị Lan (mã …11)", "- Ba Nơi: cả tài khoản (mã …12)",
      "", "Nơi: cả tài khoản", "App xin: bot", "Hết hạn sau 10 phút."]);
    expect(done).toMatchObject({ status: "done", result: { changed: true, group_id: "900", link_enabled: true } });
    expect(client.acts).toEqual([{ name: "createGroup", groupName: "Thử gateway", members: [LAN, BA] }]);
    expect(JSON.stringify(done)).not.toContain("bi-mat");
  });

  it("says who could not be put in the new group", async () => {
    refuses = [BA];
    expect(await go("group.create", { name: "Thử", uids: [LAN, BA] }, null)).toMatchObject({ status: "failed", error: "partial", result: { group_id: "900", done: [{ id: LAN }], not_done: [{ id: BA }] } });
    refuses = [LAN];
    expect(await go("group.create", { name: "Thử", uids: [LAN] }, null)).toMatchObject({ status: "failed", error: "partial", result: { group_id: "900" } });
  });

  it("renames, showing the live name and not the stored one", async () => {
    expect((await go("group.rename", { name: "Nhóm bếp mới" })).status).toBe("done");
    expect(asked()).toContain("Tên cũ: Nhóm bếp\nTên mới: Nhóm bếp mới\n\nNơi: nhóm “Nhóm bếp” (mã …500)");
    expect(groups["500"]!.name).toBe("Nhóm bếp mới");
    for (const name of ["a\nb", "a\u200Bb", "", "x".repeat(101)]) expect((await create("group.rename", { name })).statusCode, JSON.stringify(name)).toBe(400);
  });

  it("changes only the settings asked for and sends all the others as they are", async () => {
    expect((await go("group.settings", { approve_members: true, highlight_admin: false })).status).toBe("done");
    expect(asked()).toContain("- Làm nổi tin của quản trị: bật → TẮT\n- Duyệt người vào nhóm: tắt → BẬT");
    expect(groups["500"]!.setting).toEqual({ ...SETTING, joinAppr: 1, signAdminMsg: 0, addMemberOnly: 1 });
    expect((client.acts[0] as { settings: object }).settings).toHaveProperty("setTopicOnly", true);
  });

  it("refuses a settings change that could wipe something", async () => {
    groups["500"]!.blocked = [LAN];
    expect(codeOf(await create("group.settings", { lock_name: true }))).toBe("not_supported");
    groups["500"]!.blocked = [];
    groups["500"]!.setting.banDuration = 5;
    expect(codeOf(await create("group.settings", { lock_name: true }))).toBe("not_supported");
    groups["500"]!.setting = { blockName: 0 };
    expect(codeOf(await create("group.settings", { lock_name: true }))).toBe("not_supported");
    groups["500"]!.setting = { ...SETTING };
    expect(codeOf(await create("group.settings", { hide_members: true }))).toBe("not_supported");
    expect(codeOf(await create("group.settings", { lock_name: false }))).toBe("nothing_to_do");
    expect((await create("group.settings", {})).statusCode).toBe(400);
    expect((await create("group.settings", { topic_only: true })).statusCode).toBe(400);
  });

  it("notices when another setting changed along with the one asked for", async () => {
    client.actScript = async (action) => { await zalo(action); groups["500"]!.setting.addMemberOnly = 1; return ""; };
    await expect(direct(quick(), "group.settings", { lock_name: true })).rejects.toMatchObject({ unknown: true, item: { error: "group_mismatch", result: { different: ["addMemberOnly"], requested_ok: true } } });
    client.actScript = async () => "";
    await expect(direct(quick(), "group.settings", { lock_polls: true })).rejects.toMatchObject({ item: { result: { different: ["lockCreatePoll"], requested_ok: false } } });
  });

  it("takes the buttons away at once, and the outcome comes last", async () => {
    await go("group.rename", { name: "Mới" });
    await vi.waitFor(() => { expect(String(sent.at(-1)?.body.text)).toContain("Đã làm xong."); }, 5000);
    const edits = sent.filter(({ method }) => method === "editMessageText");
    expect(edits.map(({ body }) => String(body.text).split("\n")[0])).toEqual(["Đã đồng ý, đang chạy…", "Đã làm xong."]);
    expect(edits.every(({ body }) => body.reply_markup === undefined)).toBe(true);
  });

  it("adds, removes, reviews, promotes, blocks and handles the link, each checked on Zalo", async () => {
    const group = groups["500"]!;
    expect(await go("group.add_members", { uids: [LAN] })).toMatchObject({ status: "done", result: { done: [{ id: LAN, name: "Chị Lan" }] } });
    expect(group.members).toContain(LAN);
    expect((await go("group.remove_members", { uids: [LAN, TU] })).status).toBe("done");
    expect(asked()).toContain("XOÁ 2 người khỏi nhóm:\n- Chị Lan (mã …11)\n- Tú (mã …13, phó nhóm)");
    expect((await go("group.review_pending", { uids: [HOA], approve: true })).status).toBe("done");
    expect(asked()).toContain("- Zalo 14 (mã …14)");
    expect(group.members).toContain(HOA);
    expect((await go("group.add_deputies", { uids: [HOA] })).status).toBe("done");
    expect((await go("group.remove_deputies", { uids: [HOA] })).status).toBe("done");
    expect((await go("group.block_members", { uids: [HOA] })).status).toBe("done");
    expect((await go("group.unblock_members", { uids: [HOA] })).status).toBe("done");
    expect(group.blocked).toEqual([]);
    expect((await go("group.enable_link")).status).toBe("done");
    expect((await go("group.disable_link")).status).toBe("done");
    expect(group.link).toBe(0);
  });

  it("rejects someone waiting, and says an invitation cannot be checked", async () => {
    expect((await go("group.review_pending", { uids: [HOA], approve: false })).status).toBe("done");
    expect(asked()).toContain("TỪ CHỐI 1 người");
    expect(groups["500"]!.members).not.toContain(HOA);
    expect(await go("group.invite", { uid: LAN })).toMatchObject({ status: "done", result: { changed: true, verified: false } });
    await vi.waitFor(() => { expect(String(sent.at(-1)?.body.text)).toContain("không kiểm lại được"); }, 5000);
    refuses = [LAN];
    expect(await go("group.invite", { uid: LAN })).toMatchObject({ status: "failed", error: "refused" });
  });

  it("does nothing without the owner, the manage permission, or the right scope", async () => {
    const item = await drafted("group.remove_members", { uids: [BA] });
    await expect(quick().run(item.id, "bot", read)).rejects.toBeInstanceOf(ActionNeedsConfirmError);
    expect((await create("group.rename", { name: "x" }, keys.outbox)).statusCode).toBe(403);
    expect((await create("group.rename", { name: "x" }, keys.narrow, "501")).statusCode).toBe(404);
    expect((await create("group.rename", { name: "x" }, keys.narrow)).statusCode).toBe(201);
    expect((await create("group.add_members", { uids: [LAN] }, keys.narrow)).statusCode).toBe(403);
    expect((await create("group.invite", { uid: LAN }, keys.narrow)).statusCode).toBe(403);
    expect((await create("group.create", { name: "x", uids: [LAN] }, keys.narrow, null)).statusCode).toBe(403);
    expect((await create("group.rename", { name: "x" }, keys.bot, "11")).statusCode).toBe(400);
    expect(client.acts).toEqual([]);
  });

  it("keeps what a narrow key may not see out of its reach", async () => {
    // Nháp do key rộng tạo: key hẹp cùng nhóm không thấy, không xin chạy được.
    for (const [action, params] of [["group.add_members", { uids: [LAN] }], ["group.invite", { uid: LAN }], ["group.enable_link", {}]] as const) {
      const { id } = await drafted(action, params);
      expect((await call("GET", `/v1/actions/${id}`, undefined, keys.narrow)).statusCode, action).toBe(404);
      expect((await call("POST", `/v1/actions/${id}/run`, { confirm: true }, keys.narrow)).statusCode, action).toBe(404);
      expect((await create(action, params, keys.narrow)).statusCode, action).toBe(403);
    }
    expect((await call("GET", "/v1/actions", undefined, keys.narrow)).json()).toEqual({ data: [] });
    expect(sent).toEqual([]);
    // Tên chat riêng chỉ cho key thấy tất cả.
    groups["500"]!.members.push(LAN);
    const names = async (key: string) => (await create("group.remove_members", { uids: [LAN] }, key)).json<{ target: { people: { name: string }[] } }>().target.people[0]!.name;
    expect(await names(keys.narrow)).toBe("Lan");
    await query("UPDATE people SET contact_name='Lan bên thuế' WHERE uid='11'");
    expect(await names(keys.narrow)).toBe("Lan");
    expect(await names(keys.bot)).toBe("Lan bên thuế");
    await query("UPDATE people SET contact_name=NULL WHERE uid='11'");
    expect(await names(keys.bot)).toBe("Chị Lan");
    const done = await go("group.remove_members", { uids: [LAN] });
    expect(done.result).toMatchObject({ done: [{ id: LAN, name: "Chị Lan" }] });
    const seen = (await call("GET", "/v1/actions", undefined, keys.narrow)).body;
    expect(seen).toContain('"done":[{"id":"11","name":null}]');
    expect(seen).not.toContain("Chị Lan");
    expect((await call("GET", "/v1/actions")).body).toContain("Chị Lan");
  });

  it("does not say it turned someone away when they got in", async () => {
    client.actScript = async () => { groups["500"]!.pending = []; groups["500"]!.members.push(HOA); return { [HOA]: 178 }; };
    expect(await go("group.review_pending", { uids: [HOA], approve: false })).toMatchObject({ status: "failed", error: "refused" });
    groups["500"]!.pending = [LAN];
    client.actScript = async () => { groups["500"]!.pending = []; return { [LAN]: 170 }; };
    await expect(direct(quick(), "group.review_pending", { uids: [LAN], approve: false })).rejects.toMatchObject({ unknown: true, item: { error: "group_unverified" } });
  });

  it("builds a settings change on what was read last", async () => {
    let looks = 0;
    client.read = async (what) => {
      const answer = await read(what);
      // Lần thứ hai là lúc chạy: chủ nhóm đổi mục khác trên điện thoại đúng lúc đó.
      if (what.name === "getGroupBlockedMember" && (looks += 1) === 2) groups["500"]!.setting.lockSendMsg = 1;
      return answer;
    };
    expect((await go("group.settings", { lock_name: true })).status).toBe("done");
    expect(groups["500"]!.setting).toMatchObject({ blockName: 1, lockSendMsg: 1 });
  });

  it("refuses people it does not know, the owner, and people in the wrong place", async () => {
    expect((await create("group.add_members", { uids: [STRANGER] })).statusCode).toBe(400);
    expect((await create("group.create", { name: "x", uids: [STRANGER] }, keys.bot, null)).statusCode).toBe(400);
    expect(codeOf(await create("group.add_members", { uids: [BA] }))).toBe("nothing_to_do");
    for (const action of ["group.remove_members", "group.add_deputies", "group.block_members"]) {
      expect((await create(action, { uids: [ME] })).statusCode, action).toBe(400);
      expect((await create(action, { uids: [LAN] })).statusCode, action).toBe(400);
    }
    expect((await create("group.review_pending", { uids: [LAN], approve: true })).statusCode).toBe(400);
    expect((await create("group.remove_members", { uids: Array.from({ length: 11 }, (_, index) => String(20 + index)) })).statusCode).toBe(400);
  });

  it("knows what a deputy and a member cannot do", async () => {
    Object.assign(groups["500"]!, { owner: BA, admins: [ME] });
    expect(codeOf(await create("group.add_deputies", { uids: [TU] }))).toBe("not_allowed");
    expect(codeOf(await create("group.remove_members", { uids: [BA] }))).toBe("not_allowed");
    groups["500"]!.admins = [];
    expect(codeOf(await create("group.enable_link"))).toBe("not_allowed");
    expect((await create("group.rename", { name: "x" })).statusCode).toBe(201);
    groups["500"]!.setting.blockName = 1;
    expect(codeOf(await create("group.rename", { name: "x" }))).toBe("not_allowed");
    groups["500"]!.members = [BA];
    expect(codeOf(await create("group.rename", { name: "x" }))).toBe("not_allowed");
  });

  it("does not guess when Zalo leaves members out of the list", async () => {
    groups["500"]!.total = 50;
    expect(codeOf(await create("group.remove_members", { uids: [BA] }))).toBe("not_supported");
    expect(codeOf(await create("group.add_members", { uids: [LAN] }))).toBe("not_supported");
  });

  it("does not run when the group or the person changed after the owner was asked", async () => {
    const changes: [string, object, (group: Group) => void][] = [
      ["group.remove_members", { uids: [BA] }, (group) => { group.name = "Tên khác"; }],
      ["group.remove_members", { uids: [BA] }, (group) => { group.admins.push(BA); }],
      ["group.remove_members", { uids: [BA, TU] }, (group) => { group.members = [ME, TU]; }],
      ["group.remove_members", { uids: [BA] }, (group) => { group.owner = TU; group.admins = [ME]; }],
      ["group.review_pending", { uids: [HOA], approve: true }, (group) => { group.pending = []; }],
      ["group.settings", { lock_name: true, lock_polls: true }, (group) => { group.setting.blockName = 1; }],
    ];
    for (const [action, params, change] of changes) {
      groups["500"] = { name: "Nhóm bếp", owner: ME, admins: [TU], members: [ME, BA, TU], pending: [HOA], blocked: [], link: 0, setting: { ...SETTING } };
      const item = await drafted(action, params);
      const group = groups["500"];
      expect(await approve(item.id, () => change(group)), action).toMatchObject({ status: "draft", error: "target_gone" });
    }
    expect(client.acts).toEqual([]);
  });

  it("hands over, disbands and upgrades only as the owner, and warns there is no way back", async () => {
    groups["501"] = { ...groups["500"]!, name: "Nhóm khác", members: [ME] };
    expect((await go("group.upgrade_community")).status).toBe("done");
    expect(asked()).toContain("Không hoàn tác được.");
    expect(codeOf(await create("group.upgrade_community"))).toBe("nothing_to_do");
    expect((await create("group.transfer_owner", { uid: LAN })).statusCode).toBe(400);
    expect((await go("group.transfer_owner", { uid: TU })).status).toBe("done");
    expect(asked()).toContain("GIAO CHỦ NHÓM. Tài khoản này không còn là chủ nhóm.\nChủ mới:\n- Tú (mã …13, phó nhóm)\nNhóm có 3 thành viên.");
    expect(groups["500"]!.owner).toBe(TU);
    for (const [action, params] of [["group.transfer_owner", { uid: BA }], ["group.disperse", {}], ["group.upgrade_community", {}]] as const) expect(codeOf(await create(action, params)), action).toBe("not_allowed");
    groups["500"]!.owner = ME;
    expect((await go("group.disperse")).status).toBe("done");
    expect(asked()).toContain("GIẢI TÁN NHÓM. Mọi người đều mất nhóm này.\nNhóm có 3 thành viên.\nTin đã lưu ở gateway vẫn còn.");
    expect(client.acts.at(-1)).toEqual({ name: "disperseGroup", groupId: "500" });
    expect(Object.keys(groups)).toEqual(["501"]);
  });

  it("tells the owner how the group is now, not how it was when the draft was made", async () => {
    groups["501"] = { ...groups["500"]!, members: [ME] };
    const old = await drafted("group.disperse");
    groups["500"]!.members.push(LAN, HOA);
    groups["500"]!.name = "Tên mới";
    expect((await approve(old.id)).status).toBe("done");
    expect(asked()).toContain("Nhóm có 5 thành viên.");
    expect(asked()).toContain("Nơi: nhóm “Tên mới”");
  });

  it("does not put a private chat name in a narrow key's draft when a wide key asks", async () => {
    groups["500"]!.members.push(LAN);
    const item = (await create("group.remove_members", { uids: [LAN] }, keys.narrow)).json<{ id: string; target: { people: { name: string }[] } }>();
    const before = item.target.people[0]!.name;
    await ask(item.id);
    const after = (await call("GET", `/v1/actions/${item.id}`, undefined, keys.narrow)).json<{ target: { people: { name: string }[] } }>();
    expect(after.target.people[0]!.name).toBe(before);
  });

  it("does not ask with a text built from another version of the draft", async () => {
    const item = await drafted("group.remove_members", { uids: [BA] });
    const key = (await query("SELECT id::text AS id FROM api_keys WHERE name = 'bot'")).rows[0] as { id: string };
    const hash = async () => ((await query(`SELECT ${PARAMS_HASH_SQL} AS hash FROM zalo_actions a WHERE a.id = $1`, [item.id])).rows[0] as { hash: string }).hash;
    const open = (shownHash: string) => openConfirmation(database.pool, { actionId: item.id, keyId: key.id, channel: "cli", nonceHash: null, summary: "x", shownHash });
    const old = await hash();
    await query(`UPDATE zalo_actions SET target = target || '{"name":"Tên khác"}' WHERE id = $1`, [item.id]);
    expect(await open(old)).toEqual({ ok: false, reason: "not_draft" });
    expect((await query("SELECT status FROM zalo_actions WHERE id = $1", [item.id])).rows).toEqual([{ status: "draft" }]);
    expect(await open(await hash())).toMatchObject({ ok: true });
  });

  it("does not ask when the draft no longer makes sense, and the draft stays", async () => {
    const item = await drafted("group.remove_members", { uids: [BA] });
    groups["500"]!.members = [ME, TU];
    const response = await call("POST", `/v1/actions/${item.id}/run`, { confirm: true });
    expect([response.statusCode, codeOf(response)]).toEqual([409, "target_gone"]);
    expect((await itemOf(item.id)).status).toBe("draft");
    expect(sent).toEqual([]);
  });

  it("will not hand a group to someone without a name, or leave one Zalo does not list", async () => {
    groups["500"]!.members.push(HOA);
    expect(codeOf(await create("group.transfer_owner", { uid: HOA }))).toBe("not_supported");
    client.read = async (what) => what.name === "getAllGroups" ? { gridVerMap: { "999": "1" } } : read(what);
    expect(codeOf(await create("group.disperse"))).toBe("not_supported");
    // Nhóm lớn: Zalo không liệt kê chính mình trong thành viên, vẫn rời được.
    client.read = read;
    groups["501"] = { ...groups["500"]!, members: [BA], owner: BA, admins: [], total: 900 };
    expect((await create("group.leave", {}, keys.bot, "501")).statusCode).toBe(201);
  });

  it("leaves only when someone else owns the group", async () => {
    groups["501"] = { ...groups["500"]!, members: [ME] };
    expect(codeOf(await create("group.leave"))).toBe("not_allowed");
    Object.assign(groups["500"]!, { owner: BA, admins: [] });
    expect((await go("group.leave", { silent: true })).status).toBe("done");
    expect(asked()).toContain("Rời im lặng");
    expect(client.acts).toEqual([{ name: "leaveGroup", groupId: "500", silent: true }]);
  });

  it("does not disband a group that changed hands, and does not take silence for done", async () => {
    const item = await drafted("group.disperse");
    expect(await approve(item.id, () => { Object.assign(groups["500"]!, { owner: TU, admins: [ME] }); })).toMatchObject({ status: "draft", error: "target_gone" });
    groups["500"]!.owner = ME;
    client.actScript = async () => "";
    await expect(direct(quick(), "group.disperse")).rejects.toMatchObject({ unknown: true, item: { error: "group_mismatch" } });
    // Danh sách nhóm rỗng có thể là câu trả lời hỏng.
    client.actScript = zalo;
    await expect(direct(quick(), "group.disperse")).rejects.toMatchObject({ unknown: true, item: { error: "group_unverified" } });
  });

  it("is done without calling Zalo when it is already so, and ignores other people coming and going", async () => {
    const item = await drafted("group.remove_members", { uids: [BA] });
    expect(await approve(item.id, () => { groups["500"]!.members = [ME, TU]; })).toMatchObject({ status: "done", result: { changed: false } });
    expect(client.acts).toEqual([]);
    const next = await drafted("group.add_members", { uids: [LAN] });
    groups["500"]!.members.push(HOA);
    expect((await approve(next.id)).status).toBe("done");
  });

  it("names who was refused, and does not call silence a refusal", async () => {
    refuses = [LAN];
    expect(await go("group.add_members", { uids: [LAN] }).then((item) => item.error)).toBe("refused");
    groups["501"] = { ...groups["500"]!, members: [ME], admins: [] };
    await expect(direct(quick(), "group.add_members", { uids: [LAN, HOA] })).rejects.toMatchObject({ item: { error: "partial", result: { done: [{ id: HOA }], not_done: [{ id: LAN }] } } });
    client.actScript = async () => "";
    await expect(direct(quick(), "group.remove_members", { uids: [BA] })).rejects.toMatchObject({ unknown: true, item: { error: "group_mismatch" } });
  });

  it("reads twice when the first answer is old, and trusts Zalo's list over a broken reply", async () => {
    const service = quick();
    client.actScript = async (action) => { setTimeout(() => void zalo(action), 2); throw new Error("unreadable reply"); };
    expect(await direct(new ActionService(database.pool, () => client, process.env, 1000, 60), "group.rename", { name: "Mới" })).toMatchObject({ status: "done" });
    client.actScript = async () => { throw Object.assign(new Error("no"), { code: 166 }); };
    await expect(direct(service, "group.rename", { name: "Mới nữa" })).rejects.toMatchObject({ unknown: false, item: { error: "zalo_166" } });
    // Tạo nhóm mà câu trả lời hỏng: không biết mã nhóm, nên không dám nói gì.
    client.actScript = async (action) => { await zalo(action); throw new Error("unreadable reply"); };
    await expect(direct(service, "group.create", { name: "Thử", uids: [LAN] }, null)).rejects.toMatchObject({ unknown: true, item: { error: "group_unverified" } });
  });

  it("holds later changes to the same group while one is still hanging", async () => {
    const service = quick(50);
    let land = (): void => undefined;
    client.actScript = (action) => { client.actScript = zalo; return new Promise((resolve) => { land = () => resolve(zalo(action)); }); };
    await expect(direct(service, "group.rename", { name: "Treo" })).rejects.toMatchObject({ unknown: true, item: { error: "timeout_unknown" } });
    await expect(direct(service, "group.enable_link")).rejects.toMatchObject({ name: "ActionEarlierWriteError" });
    land();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await direct(service, "group.enable_link")).toMatchObject({ status: "done" });
  });
});
