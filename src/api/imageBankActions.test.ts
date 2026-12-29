// Đổi ảnh đại diện, ảnh nhóm và thẻ ngân hàng qua hàng chờ thao tác (spec 2026-12-29 đổi ảnh, thẻ ngân hàng). Số tài khoản, tên đều là giả.
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionService } from "../actions/index.js";
import { BANK_ACTIONS, bankAccounts } from "../actions/bank.js";
import { isHeavy } from "../actions/heavy.js";
import { checkImage, clearImages, IMAGE_ACTIONS } from "../actions/images.js";
import { createKey } from "../admin.js";
import type { ConfirmSettings } from "../confirm/settings.js";
import { logger } from "../logger.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient, type ZaloActionCall, type ZaloReadCall } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const OWNER = "777", ME = "1", NUMBER = "0123456789", OTHER = "9876543210";
const ACCOUNTS = [{ id: "chinh", bank: "ACB", number: NUMBER, holder: "NGUYEN VAN A" }, { id: "phu", bank: "BIDV", number: OTHER, holder: "NGUYEN VAN A" }];
const ACB = 970416, BIDV = 970418;
type Item = { id: string; status: string; error: string | null; result: Record<string, unknown> | null; target: Record<string, unknown> | null };

/** JPEG tối thiểu có header cỡ ảnh; `mark` để hai ảnh khác băm. */
const jpeg = (width: number, height: number, mark = 0): Buffer => {
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0"), Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0]), sof, Buffer.from([0xff, 0xda, 0, 2, mark, 0xff, 0xd9])]);
};

describe("image and bank actions", () => {
  it("are all heavy", () => { for (const action of [...IMAGE_ACTIONS, ...BANK_ACTIONS]) expect(isHeavy(action), action).toBe(true); });

  it("takes only a JPEG of a usable size", () => {
    expect(checkImage(jpeg(800, 600))).toMatchObject({ width: 800, height: 600 });
    for (const bad of [Buffer.from("GIF89a"), Buffer.alloc(0), Buffer.from([0xff, 0xd8, 0xff]), jpeg(99, 99), jpeg(5001, 4000), jpeg(900, 400)]) {
      expect(() => checkImage(bad)).toThrow(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("closes the bank part when BANK_ACCOUNTS is missing or wrong", () => {
    const parse = (value: unknown) => bankAccounts({ BANK_ACCOUNTS: typeof value === "string" ? value : JSON.stringify(value) });
    expect(parse(ACCOUNTS)).toEqual(ACCOUNTS);
    const [first] = ACCOUNTS;
    for (const bad of ["", "{", [], [first, first], [{ ...first, bank: "constructor" }], [{ ...first, bank: "970416" }], [{ ...first, number: "12 34" }], [{ ...first, holder: "Nguyễn Văn A" }], [{ ...first, extra: 1 }]]) {
      expect(parse(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe.skipIf(!testDatabaseUrl)("API v1 image and bank actions", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let cliServer: FastifyInstance;
  let client: FakeZaloClient;
  let avatar: unknown;
  let group: { avt: string; blockName: number; creatorId: string };
  let banks: Record<string, unknown>[];
  let clockNow = 1_000_000;
  let photoFails = false;
  let sent: { method: string; body: Record<string, unknown>; photo?: Buffer }[] = [];
  const keys = { bot: "", other: "", outbox: "", narrow: "" };
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);

  const read = async (call: ZaloReadCall): Promise<unknown> => {
    switch (call.name) {
      case "fetchAccountInfo": return { profile: { avatar } };
      case "getGroupInfo": return { gridInfoMap: { 500: { name: "Bếp", creatorId: group.creatorId, adminIds: [], memVerList: ["1_0", "11_0"], totalMember: 2, avt: group.avt, setting: { blockName: group.blockName } } } };
      case "getListBankAccount": return { hasMore: false, total: banks.length, myBanks: banks };
      default: throw new Error("unexpected read");
    }
  };
  const saved = (id: number, bin: number, number: string) => ({ account_id: id, bin, bank_number: number, holder_name: "NGUYEN VAN A", is_default: id === 1 });
  /** Dạng tin thẻ Zalo trả về thật (30/12/2026): chỉ có link tới trang thẻ, không có số tài khoản. */
  let cardNo = 0;
  const card = (thread: string, sender: string, action = "zinstant.bankcard") => query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,msg_type,raw) VALUES ($1,$2,$3,now(),'chat.webcontent',$4)",
    [`card-${cardNo += 1}`, thread, sender, JSON.stringify({ msgType: "chat.webcontent", content: { href: "", title: "", action, params: JSON.stringify({ item: { data_url: "https://zinst.example/the" }, customMsg: { msg: { vi: "[Tài khoản ngân hàng]" } } }) } })]);
  const zalo = async (call: ZaloActionCall): Promise<unknown> => {
    switch (call.name) {
      case "changeAccountAvatar": avatar = "https://b.example/moi.jpg"; return "";
      case "changeGroupAvatar": group.avt = "https://b.example/nhom-moi.jpg"; return "";
      case "sendBankCard": await card(call.threadId, "1"); return "";
      case "createBankAccount": banks = [...banks, saved(9, call.bin, call.number)]; return {};
      case "updateBankAccount": banks = banks.map((item) => item.account_id === call.accountId ? saved(call.accountId, call.bin, call.number) : item); return {};
      case "deleteBankAccount": banks = banks.filter((item) => item.account_id !== call.accountId); return {};
      default: throw new Error("unexpected call");
    }
  };
  const call = (method: "GET" | "POST", url: string, payload?: object, key = keys.bot, to = server) =>
    to.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const upload = (id: string, data: Buffer, key = keys.bot, type = "image/jpeg") =>
    server.inject({ method: "PUT", url: `/v1/actions/${id}/image`, headers: { authorization: `Bearer ${key}`, "content-type": type }, payload: data });
  const create = (action: string, params: object = {}, thread?: string, key = keys.bot) => call("POST", "/v1/actions", { action, params, ...(thread === undefined ? {} : { thread_id: thread }) }, key);
  const drafted = async (action: string, params: object = {}, thread?: string) => {
    const response = await create(action, params, thread);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Item>();
  };
  const withImage = async (action: string, thread?: string, data = jpeg(800, 800)) => {
    const { id } = await drafted(action, {}, thread);
    expect((await upload(id, data)).statusCode).toBe(200);
    return id;
  };
  const run = (id: string, key = keys.bot, to = server) => call("POST", `/v1/actions/${id}/run`, { confirm: true }, key, to);
  const codeOf = (response: { json: () => unknown }) => (response.json() as { error: { code: string } }).error.code;
  const asked = () => String(sent.filter(({ method }) => method === "sendMessage").at(-1)?.body.text);
  const itemOf = async (id: string) => (await query("SELECT status, error, result FROM zalo_actions WHERE id = $1", [id])).rows[0] as Item;
  const approve = async (id: string, meanwhile: () => unknown = () => undefined): Promise<Item> => {
    const response = await run(id);
    expect(response.statusCode, response.body).toBe(202);
    await meanwhile();
    const markup = sent.filter(({ method }) => method === "sendMessage").at(-1)!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    expect((await call("POST", "/v1/confirmations", { callback_query_id: "1", callback_data: markup.inline_keyboard[0]![0]!.callback_data, user_id: OWNER, chat_id: OWNER })).json()).toMatchObject({ result: "accepted" });
    await vi.waitFor(async () => { expect(["waiting_confirm", "approved"]).not.toContain((await itemOf(id)).status); }, 10_000);
    return itemOf(id);
  };
  const go = async (action: string, params: object = {}, thread?: string) => approve((await drafted(action, params, thread)).id);
  /** Chạy thẳng với giờ chờ ngắn, để thử nhánh đọc lại không khớp. */
  const direct = async (id: string, cardWaitMs = 20) => {
    expect((await run(id)).statusCode).toBe(202);
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [id])).rows[0] as { params_hash: string };
    return new ActionService(database.pool, () => client, process.env, 1000, 5, 0, cardWaitMs).run(id, "bot", read, { paramsHash });
  };

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "image_bank_actions");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('1')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('11',1,'user','Chị Lan'), ('500',1,'group','Bếp')");
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canManage: true })).key;
    keys.other = (await createKey(database.pool, { name: "other", all: true, tags: [], threadIds: [], canManage: true })).key;
    keys.outbox = (await createKey(database.pool, { name: "outbox", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.narrow = (await createKey(database.pool, { name: "narrow", all: false, tags: [], threadIds: ["500"], canManage: true })).key;
    const telegram = (async (url: string, init: RequestInit) => {
      const method = String(url).split("/").at(-1)!;
      if (init.body instanceof FormData) {
        const photo = Buffer.from(await (init.body.get("photo") as Blob).arrayBuffer());
        sent.push({ method, body: { chat_id: init.body.get("chat_id"), caption: init.body.get("caption") }, photo });
        return new Response(JSON.stringify(photoFails ? { ok: false } : { ok: true, result: { message_id: 4 } }), { status: photoFails ? 400 : 200 });
      }
      sent.push({ method, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: 5 } : true }));
    }) as unknown as typeof fetch;
    const build = (confirm: ConfirmSettings) => buildServer({ pool: database.pool, encryptionKey: Buffer.alloc(32, 7), listenerStatus: () => "connected", zaloClient: () => client, now: () => (clockNow += 600_000),
      zaloReader: () => (what: ZaloReadCall) => client.read(what), confirmFetch: telegram, confirm });
    server = build({ channel: "telegram", telegram: { botToken: "1:FAKE", chatId: OWNER, ownerId: OWNER, receive: "relay" } });
    cliServer = build({ channel: "cli" });
    await server.ready();
    await cliServer.ready();
  });
  beforeEach(async () => {
    await query("TRUNCATE action_confirmations, action_files, zalo_actions, messages RESTART IDENTITY CASCADE");
    await query("INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,ts,raw) VALUES ('m1','c1','11','11',now(),'{}')");
    sent = [];
    photoFails = false;
    avatar = "https://a.example/cu.jpg";
    group = { avt: "https://a.example/nhom-cu.jpg", blockName: 1, creatorId: ME };
    banks = [saved(1, BIDV, OTHER)];
    client = Object.assign(new FakeZaloClient(), { ownId: ME });
    client.read = read;
    client.actScript = zalo;
    vi.stubEnv("SEND_MODE", "approve");
    vi.stubEnv("BANK_ACCOUNTS", JSON.stringify(ACCOUNTS));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => { await server?.close(); await cliServer?.close(); await database?.drop(); });

  it("shows the owner the very picture before asking, then sets it", async () => {
    const data = jpeg(800, 600);
    const id = await withImage("profile.avatar", undefined, data);
    expect(await approve(id)).toMatchObject({ status: "done", result: { changed: true } });
    expect(sent.slice(0, 2).map(({ method }) => method)).toEqual(["sendPhoto", "sendMessage"]);
    expect(sent[0]).toMatchObject({ body: { chat_id: OWNER, caption: `Ảnh của việc số ${id}` } });
    expect(sent[0]!.photo!.equals(data)).toBe(true);
    expect(sent[1]!.body.reply_parameters).toEqual({ message_id: 4 });
    expect(asked()).toContain("Đổi ảnh đại diện Zalo, ai xem hồ sơ cũng thấy.\nẢnh mới: ở tin ngay phía trên, 800 × 600.");
    expect(client.acts).toEqual([{ name: "changeAccountAvatar", image: { data, width: 800, height: 600 } }]);
  });

  it("sets a group picture only when the account may", async () => {
    const id = await withImage("group.avatar", "500");
    expect((await approve(id)).status).toBe("done");
    expect(asked()).toContain("Đổi ảnh nhóm, cả nhóm đều thấy.");
    expect(client.acts).toMatchObject([{ name: "changeGroupAvatar", groupId: "500" }]);
    group.creatorId = "11";
    expect(codeOf(await create("group.avatar", {}, "500"))).toBe("not_allowed");
    group.blockName = 0;
    expect((await create("group.avatar", {}, "500")).statusCode).toBe(201);
    expect((await create("group.avatar", {}, "11")).statusCode).toBe(400);
  });

  it("does not ask without a picture, or on a channel that cannot show it", async () => {
    const { id, target } = await drafted("profile.avatar");
    expect(target).toMatchObject({ image: null });
    expect(codeOf(await run(id))).toBe("image_required");
    await upload(id, jpeg(300, 300));
    expect(codeOf(await run(id, keys.bot, cliServer))).toBe("confirm_no_image");
    photoFails = true;
    expect(codeOf(await run(id))).toBe("confirm_unavailable");
    expect(await itemOf(id)).toMatchObject({ status: "draft" });
    expect(sent.some(({ method }) => method === "sendMessage")).toBe(false);
    expect(client.acts).toEqual([]);
  });

  it("does not let the picture change once the owner is asked", async () => {
    const id = await withImage("profile.avatar", undefined, jpeg(300, 300, 1));
    expect((await upload(id, jpeg(400, 400, 2))).json()).toMatchObject({ target: { image: { width: 400 } } });
    const item = await approve(id, async () => {
      expect(codeOf(await upload(id, jpeg(500, 500)))).toBe("invalid_state");
      // Sửa thẳng trong database cả ảnh lẫn băm: vẫn không khớp thứ đã đồng ý.
      const other = checkImage(jpeg(500, 500, 3));
      await query("UPDATE action_files SET data = $2, sha256 = $3 WHERE action_id = $1", [id, other.data, other.sha256]);
    });
    expect(item).toMatchObject({ status: "draft", error: "target_gone" });
    const broken = await withImage("profile.avatar");
    expect(await approve(broken, () => query("UPDATE action_files SET data = '\\x00' WHERE action_id = $1", [broken]))).toMatchObject({ status: "draft", error: "image_required" });
    expect(client.acts).toEqual([]);
  });

  it("takes a picture only from the key that made the draft, as JPEG, within the limit", async () => {
    const { id } = await drafted("profile.avatar");
    const image = jpeg(300, 300);
    for (const [key, status] of [[keys.other, 403], [keys.outbox, 403], [keys.narrow, 404]] as const) expect((await upload(id, image, key)).statusCode).toBe(status);
    expect((await upload(id, image, keys.bot, "image/png")).statusCode).toBe(415);
    expect((await upload(id, Buffer.from("not a picture"))).statusCode).toBe(400);
    expect((await upload(id, Buffer.concat([image, Buffer.alloc(5 * 1024 * 1024)]))).statusCode).toBe(413);
    const bio = await create("confirm.test");
    expect((await upload(bio.json<Item>().id, image)).statusCode).toBe(400);
    expect((await query("SELECT 1 FROM action_files")).rows).toEqual([]);
  });

  it("does not call it done when Zalo still shows the old picture", async () => {
    client.actScript = async () => { avatar = "https://other-host.example/cu.jpg"; return ""; };
    await expect(direct(await withImage("profile.avatar"))).rejects.toMatchObject({ unknown: true, item: { error: "profile_mismatch" } });
    client.actScript = async () => "";
    await expect(direct(await withImage("group.avatar", "500"))).rejects.toMatchObject({ unknown: true, item: { error: "group_mismatch" } });
  });

  it("drops pictures of finished actions after a day and keeps the rest", async () => {
    const done = await withImage("profile.avatar"), recent = await withImage("profile.avatar"), draft = await withImage("profile.avatar"), old = await withImage("profile.avatar");
    await query("UPDATE zalo_actions SET status = 'done', done_at = now() - interval '2 days' WHERE id = $1", [done]);
    await query("UPDATE zalo_actions SET status = 'done', done_at = now() WHERE id = $1", [recent]);
    await query("UPDATE action_files SET created_at = now() - interval '31 days' WHERE action_id = $1", [old]);
    await clearImages(database.pool);
    expect((await query("SELECT action_id::text AS id FROM action_files ORDER BY 1")).rows.map(({ id }) => id)).toEqual([recent, draft].sort());
  });

  it("sends a bank card with the declared number, and calls it done only when the card comes back", async () => {
    expect(await go("bank_card.send", { account: "chinh" }, "11")).toMatchObject({ status: "done", result: { changed: true } });
    expect(asked()).toContain(`GỬI THẺ NGÂN HÀNG vào cuộc chat này.\nNgân hàng: ACB\nSố tài khoản: ${NUMBER}\nChủ tài khoản: NGUYEN VAN A`);
    expect(asked()).toContain("Chị Lan");
    expect(asked()).toContain("Không hoàn tác được.");
    expect(client.acts).toEqual([{ name: "sendBankCard", threadId: "11", kind: "user", bin: ACB, number: NUMBER, holder: "NGUYEN VAN A" }]);
    await query("DELETE FROM messages WHERE msg_id LIKE 'card-%'");
    // Thẻ về muộn, sau khi lệnh gửi đã trả lời.
    let late: Promise<unknown> = Promise.resolve();
    client.actScript = async () => { late = new Promise((resolve) => setTimeout(resolve, 150)).then(() => card("11", "1")); return ""; };
    await expect(direct((await drafted("bank_card.send", { account: "chinh" }, "11")).id, 3_000)).resolves.toMatchObject({ status: "done" });
    await late;
    await query("DELETE FROM messages WHERE msg_id LIKE 'card-%'");
    // Thẻ có từ trước lúc gửi, thẻ của người khác, thẻ ở chat khác hay tin loại khác của mình đều không tính.
    await card("11", "1");
    client.actScript = async () => { await card("11", "11"); await card("500", "1"); await card("11", "1", "recommened.link"); return ""; };
    await expect(direct((await drafted("bank_card.send", { account: "chinh" }, "11")).id)).rejects.toMatchObject({ unknown: true, item: { error: "bank_unverified" } });
  });

  it("does not send a card to a silent chat, an unknown account, or when the declared number changed", async () => {
    expect((await create("bank_card.send", { account: "la" }, "11")).statusCode).toBe(400);
    expect((await create("bank_card.send", { account: "chinh", number: "1" }, "11")).statusCode).toBe(400);
    expect(await go("bank_card.send", { account: "chinh" }, "500")).toMatchObject({ status: "draft", error: "no_recent_incoming" });
    const { id } = await drafted("bank_card.send", { account: "chinh" }, "11");
    expect(await approve(id, () => vi.stubEnv("BANK_ACCOUNTS", JSON.stringify([{ ...ACCOUNTS[0], number: "5555555555" }])))).toMatchObject({ status: "draft", error: "target_gone" });
    expect(client.acts).toEqual([]);
  });

  it("sends a card to a silent chat with RECENT_INCOMING_CHECK=off, still only after the owner agrees", async () => {
    vi.stubEnv("RECENT_INCOMING_CHECK", "off");
    await expect(direct((await drafted("bank_card.send", { account: "chinh" }, "500")).id)).resolves.toMatchObject({ status: "done" });
    expect(client.acts.map(({ name }) => name)).toEqual(["sendBankCard"]);
    client.acts.length = 0;
    const waiting = await drafted("bank_card.send", { account: "chinh" }, "500");
    expect((await run(waiting.id)).statusCode).toBe(202);
    expect(client.acts).toEqual([]);
  });

  it("saves, changes and removes a bank account, and reads it back", async () => {
    expect((await go("bank_account.create", { account: "chinh" })).status).toBe("done");
    expect(codeOf(await create("bank_account.create", { account: "chinh" }))).toBe("nothing_to_do");
    expect((await go("bank_account.delete", { bank_account_id: 9 })).status).toBe("done");
    expect(asked()).toContain(`XOÁ tài khoản ngân hàng đã lưu ở Zalo.\nNgân hàng: ACB\nSố tài khoản: ${NUMBER}`);
    expect((await go("bank_account.update", { bank_account_id: 1, account: "chinh" })).status).toBe("done");
    expect(asked()).toContain(`Đang là:\nNgân hàng: BIDV\nSố tài khoản: ${OTHER}\nChủ tài khoản: NGUYEN VAN A\nĐổi thành:\nNgân hàng: ACB\nSố tài khoản: ${NUMBER}`);
    expect(client.acts.map(({ name }) => name)).toEqual(["createBankAccount", "deleteBankAccount", "updateBankAccount"]);
    expect((await create("bank_account.delete", { bank_account_id: 77 })).statusCode).toBe(400);
    client.actScript = async () => ({});
    await expect(direct((await drafted("bank_account.delete", { bank_account_id: 1 })).id)).rejects.toMatchObject({ unknown: true, item: { error: "bank_mismatch" } });
    banks = [{ odd: true }];
    expect(codeOf(await create("bank_account.create", { account: "phu" }))).toBe("not_supported");
  });

  it("never gives a full account number to an app or to the log", async () => {
    const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(logger, level));
    const { id } = await drafted("bank_card.send", { account: "chinh" }, "11");
    const list = await call("GET", "/v1/bank-accounts");
    expect(list.json()).toEqual({ declared: [{ account: "chinh", bank: "ACB", number: "…6789", holder: "NGUYEN VAN A" }, { account: "phu", bank: "BIDV", number: "…3210", holder: "NGUYEN VAN A" }],
      saved: [{ bank_account_id: 1, bank: "BIDV", number: "…3210", holder: "NGUYEN VAN A", is_default: true }] });
    const asking = await run(id);
    const bodies = [list.body, asking.body, (await call("GET", `/v1/actions/${id}`)).body, (await call("GET", "/v1/actions")).body];
    for (const body of bodies) expect(body).not.toMatch(new RegExp(`${NUMBER}|${OTHER}`));
    expect((await call("GET", `/v1/actions/${id}`, undefined, keys.outbox)).json()).toMatchObject({ target: { kind: "bank" } });
    expect((await call("GET", `/v1/actions/${id}`, undefined, keys.outbox)).body).not.toContain("NGUYEN");
    expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toMatch(new RegExp(`${NUMBER}|${OTHER}`));
  });

  it("keeps every bank route closed without BANK_ACCOUNTS, the manage permission, or full scope", async () => {
    for (const key of [keys.outbox, keys.narrow]) expect((await call("GET", "/v1/bank-accounts", undefined, key)).statusCode).toBe(403);
    expect((await create("bank_card.send", { account: "chinh" }, "11", keys.outbox)).statusCode).toBe(403);
    expect((await create("bank_card.send", { account: "chinh" }, "11", keys.narrow)).statusCode).toBe(404);
    expect((await create("bank_account.create", { account: "chinh" }, undefined, keys.narrow)).statusCode).toBe(403);
    vi.stubEnv("BANK_ACCOUNTS", "");
    expect(codeOf(await create("bank_card.send", { account: "chinh" }, "11"))).toBe("not_supported");
    expect(codeOf(await create("bank_account.delete", { bank_account_id: 1 }))).toBe("not_supported");
    expect(codeOf(await call("GET", "/v1/bank-accounts"))).toBe("not_supported");
    expect(client.acts).toEqual([]);
  });
});
