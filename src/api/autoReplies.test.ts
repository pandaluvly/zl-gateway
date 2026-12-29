// Trả lời tự động qua hàng chờ thao tác (spec 2026-12-23): tạo và sửa phải có chủ tài khoản đồng ý, tắt và xoá thì không.
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { atClock, clock, hasHiddenText } from "../actions/autoReplies.js";
import { ActionNeedsConfirmError, ActionService } from "../actions/index.js";
import { createKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient, type ZaloActionCall, type ZaloReadCall } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const OWNER = "777";
type Item = { id: string; status: string; error: string | null; result: unknown; target: { before: Record<string, unknown> | null; after: Record<string, unknown> | null } };
type Rule = Record<string, unknown> & { id: number; enable: boolean; content: string; scope: number; modifiedTime: number };

describe("auto-reply clock", () => {
  it("reads and writes Vietnam time, whatever the day", () => {
    expect(clock(Date.parse("2022-06-16T05:00:00Z"))).toBe("12:00");
    // 23:30 UTC ngày 1 đã là ngày 2 ở Việt Nam.
    const now = Date.parse("2026-01-01T23:30:00Z");
    expect(new Date(atClock("08:15", now)).toISOString()).toBe("2026-01-02T01:15:00.000Z");
    for (const time of ["00:00", "06:59", "07:00", "23:59"]) expect(clock(atClock(time, now))).toBe(time);
  });
});

describe("auto-reply text", () => {
  it("allows Vietnamese, digits and joined emoji, and refuses what the owner cannot see", () => {
    for (const good of ["Dạ, 123 # ạ.\nCảm ơn!", "Da\u0323", "👩‍👩‍👧 ❤️ 👍🏽 1️⃣ 👩🏽‍💻", "❤️‍🔥"]) expect(hasHiddenText(good), good).toBe(false);
    for (const bad of ["a\u200Db", "a\u200Bb", "a\u202Eb", "a\u3164", "\u2800", "a\uFE0Fb", "a\tb", "a\u2028b"]) expect(hasHiddenText(bad), JSON.stringify(bad)).toBe(true);
  });
});

describe.skipIf(!testDatabaseUrl)("API v1 auto-reply actions", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let rules: Rule[];
  let clockNow = 1_000_000;
  let sent: { method: string; body: Record<string, unknown> }[] = [];
  const keys = { bot: "", outbox: "", tagged: "" };
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);

  const rule = (id: number, extra: Partial<Rule> = {}): Rule => ({ id, weight: 1, enable: false, modifiedTime: 100 + id, startTime: Date.parse("2022-06-16T05:00:00Z"), endTime: Date.parse("2022-06-16T06:30:00Z"),
    content: `Luật ${id}`, scope: 1, uids: null, ownerId: 1, recurrence: ["RRULE:FREQ=DAILY;"], createdTime: 1, ...extra });
  /** Zalo giả: ghi thật vào `rules`, như máy chủ Zalo. */
  const zalo = async (call: ZaloActionCall): Promise<unknown> => {
    if (call.name === "deleteAutoReply") { rules = rules.filter((item) => item.id !== call.ruleId); return { item: call.ruleId }; }
    if (call.name !== "createAutoReply" && call.name !== "updateAutoReply") throw new Error("unexpected call");
    const fields = { content: call.content, enable: call.enabled, startTime: call.startTime, endTime: call.endTime, scope: call.scope, uids: [...call.uids], modifiedTime: Date.now() };
    if (call.name === "createAutoReply") rules = [...rules, rule(900 + rules.length, fields)];
    else rules = rules.map((item) => item.id === call.ruleId ? { ...item, ...fields } : item);
    return { item: {} };
  };
  const call = (method: "GET" | "POST", url: string, payload?: object, key = keys.bot) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const create = (action: string, params: object, key = keys.bot) => call("POST", "/v1/actions", { action, params }, key);
  const drafted = async (action: string, params: object) => {
    const response = await create(action, params);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Item>();
  };
  const run = (id: string, key = keys.bot) => call("POST", `/v1/actions/${id}/run`, { confirm: true }, key);
  const codeOf = (response: { json: () => unknown }) => (response.json() as { error: { code: string } }).error.code;
  const asked = () => String(sent.filter(({ method }) => method === "sendMessage").at(-1)?.body.text);
  const itemOf = async (id: string) => (await query("SELECT status, error, result FROM zalo_actions WHERE id = $1", [id])).rows[0] as Item;
  /** Xin rồi chủ tài khoản bấm Đồng ý, chờ tới khi không còn chờ. */
  const approve = async (id: string): Promise<Item> => {
    const response = await run(id);
    expect(response.statusCode, response.body).toBe(202);
    const markup = sent.filter(({ method }) => method === "sendMessage").at(-1)!.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const pressed = await call("POST", "/v1/confirmations", { callback_query_id: "1", callback_data: markup.inline_keyboard[0]![0]!.callback_data, user_id: OWNER, chat_id: OWNER });
    expect(pressed.json()).toMatchObject({ result: "accepted" });
    await vi.waitFor(async () => { expect(["waiting_confirm", "approved"]).not.toContain((await itemOf(id)).status); }, 5000);
    return itemOf(id);
  };
  const base = { text: "Dạ em nhận tin rồi ạ.\nEm trả lời sau nhé.", from: "08:00", to: "17:30", audience: "strangers" };

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "auto_replies");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('1')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('101',1,'user','Chị Lan'), ('102',1,'user',E'Anh Ba\\nNơi: cả tài khoản'), ('103',1,'group','Nhóm')");
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canManage: true })).key;
    keys.outbox = (await createKey(database.pool, { name: "outbox", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.tagged = (await createKey(database.pool, { name: "tagged", all: false, tags: ["bep"], threadIds: [], canManage: true })).key;
    const telegram = (async (url: string, init: RequestInit) => {
      const method = String(url).split("/").at(-1)!;
      sent.push({ method, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, result: method === "sendMessage" ? { message_id: 5 } : true }));
    }) as unknown as typeof fetch;
    server = buildServer({ pool: database.pool, encryptionKey: Buffer.alloc(32, 7), listenerStatus: () => "connected", zaloClient: () => client, now: () => (clockNow += 600_000),
      zaloReader: () => (read: ZaloReadCall) => client.read(read), confirmFetch: telegram,
      confirm: { channel: "telegram", telegram: { botToken: "1:FAKE", chatId: OWNER, ownerId: OWNER, receive: "relay" } } });
    await server.ready();
  });
  beforeEach(async () => {
    await query("TRUNCATE action_confirmations, label_backups, action_files, zalo_actions RESTART IDENTITY");
    sent = [];
    rules = [rule(1, { scope: 0 }), rule(2)];
    client = Object.assign(new FakeZaloClient(), { ownId: "1" });
    client.read = async (read) => { if (read.name !== "getAutoReplyList") throw new Error("unexpected read"); return { item: structuredClone(rules), version: 1 }; };
    client.actScript = zalo;
    vi.stubEnv("SEND_MODE", "approve");
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => { await server?.close(); await database?.drop(); });

  it("creates a rule only after the owner agrees, always switched off, and shows the owner the whole text", async () => {
    const item = await drafted("auto_reply.create", base);
    expect(item.target).toMatchObject({ kind: "auto_reply", before: null, after: { enabled: false, from: "08:00", to: "17:30", audience: "strangers" } });
    const done = await approve(item.id);
    expect(asked().split("\n")).toEqual(["Cần xác nhận việc số 1", "", "Tạo câu trả lời tự động. Luật mới đang TẮT, chưa nhắn ai.", "Giờ: 08:00 – 17:30 mỗi ngày", "Nhắn cho: người lạ, chưa kết bạn",
      "Nội dung:", "> Dạ em nhận tin rồi ạ.", "> Em trả lời sau nhé.", "", "Nơi: cả tài khoản", "App xin: bot", "Hết hạn sau 10 phút."]);
    expect(done).toMatchObject({ status: "done", result: { changed: true, rule_id: 902 } });
    expect(client.acts).toHaveLength(1);
    expect(rules.at(-1)).toMatchObject({ enable: false, content: base.text, scope: 1, uids: [] });
    expect((await create("auto_reply.create", { ...base, enabled: true })).statusCode).toBe(400);
  });

  it("turns a rule on without changing the rest, and warns when it reaches everyone", async () => {
    const before = structuredClone(rules[0]!);
    const done = await approve((await drafted("auto_reply.update", { rule_id: 1, enabled: true })).id);
    expect(done.status).toBe("done");
    expect(asked()).toContain("BẬT câu trả lời tự động số 1. Zalo sẽ tự nhắn, không ai duyệt từng tin.");
    expect(asked()).toContain("TẤT CẢ mọi người nhắn tới, gồm cả khách quen và người nhà");
    expect(asked()).toContain("> Luật 1");
    expect(rules[0]).toMatchObject({ enable: true, content: before.content, startTime: before.startTime, endTime: before.endTime, scope: 0 });
    expect(rules[1]).toEqual(rule(2));
  });

  it("names the people a rule is for, and a name cannot forge a line", async () => {
    await approve((await drafted("auto_reply.update", { rule_id: 2, audience: "only", thread_ids: ["101", "102"] })).id);
    expect(asked()).toContain("- Chị Lan (mã …101)\n- Anh Ba Nơi: cả tài khoản (mã …102)\n");
    expect(rules[1]).toMatchObject({ scope: 2, uids: ["101", "102"] });
    // Đổi thứ khác thì danh sách người giữ nguyên.
    await approve((await drafted("auto_reply.update", { rule_id: 2, text: "Mới" })).id);
    expect(rules[1]).toMatchObject({ content: "Mới", scope: 2, uids: ["101", "102"] });
  });

  it("turns off and deletes at once, without a confirmation, even with an ordinary key", async () => {
    rules[1]!.enable = true;
    const off = await create("auto_reply.disable", { rule_id: 2 }, keys.outbox);
    // Luật bị sửa trên điện thoại sau lúc tạo nháp: vẫn tắt, và giữ nội dung mới nhất.
    Object.assign(rules[1]!, { content: "Vừa sửa trên điện thoại", modifiedTime: 999 });
    const response = await run(off.json<Item>().id, keys.outbox);
    expect(response.statusCode, response.body).toBe(200);
    expect(rules[1]).toMatchObject({ enable: false, content: "Vừa sửa trên điện thoại" });
    const removed = await create("auto_reply.delete", { rule_id: 2 }, keys.outbox);
    expect(removed.json<Item>().target.before).toMatchObject({ text: "Vừa sửa trên điện thoại" });
    expect((await run(removed.json<Item>().id, keys.outbox)).json()).toMatchObject({ status: "done", result: { changed: true, rule_id: 2 } });
    expect(rules.map((item) => item.id)).toEqual([1]);
    expect(sent).toEqual([]);
  });

  it("allows one rule for everyone to be on, checked again when it runs", async () => {
    rules.push(rule(3, { scope: 0 }));
    const waiting = await drafted("auto_reply.update", { rule_id: 3, enabled: true });
    rules[0]!.enable = true;
    expect(await approve(waiting.id)).toMatchObject({ status: "draft", error: "everyone_rule_on" });
    expect(codeOf(await create("auto_reply.update", { rule_id: 3, enabled: true }))).toBe("everyone_rule_on");
    expect(client.acts).toEqual([]);
    // Sửa chính luật đang bật thì được.
    expect((await approve((await drafted("auto_reply.update", { rule_id: 1, text: "Nội dung khác" })).id)).status).toBe("done");
  });

  it("does not run when the rule changed or went away after the draft", async () => {
    const changed = await drafted("auto_reply.update", { rule_id: 2, enabled: true });
    rules[1]!.modifiedTime = 5000;
    expect(await approve(changed.id)).toMatchObject({ status: "draft", error: "target_gone" });
    const gone = await drafted("auto_reply.delete", { rule_id: 2 });
    rules = [rules[0]!];
    expect(codeOf(await run(gone.id))).toBe("target_gone");
    expect(client.acts).toEqual([]);
  });

  it("reads back what Zalo kept: silent failures are unknown, an unreadable reply that worked is done", async () => {
    client.actScript = async () => ({ ok: true });
    expect(await approve((await drafted("auto_reply.update", { rule_id: 2, enabled: true })).id)).toMatchObject({ status: "failed", error: "auto_reply_mismatch" });
    await vi.waitFor(() => { expect(String(sent.at(-1)?.body.text)).toContain("Chưa rõ kết quả"); }, 5000);
    client.actScript = async (action) => { await zalo(action); throw new Error("unreadable reply"); };
    expect(await approve((await drafted("auto_reply.update", { rule_id: 2, enabled: true })).id)).toMatchObject({ status: "done" });
    client.actScript = async () => { throw Object.assign(new Error("no"), { code: 114 }); };
    expect(await approve((await drafted("auto_reply.create", base)).id)).toMatchObject({ status: "failed", error: "zalo_114" });
  });

  /** Lần ghi treo quá hạn; gọi hàm trả về thì nó mới tới Zalo. */
  const hangNext = (): (() => Promise<void>) => {
    let land = (): void => undefined;
    client.actScript = (action) => { client.actScript = zalo; return new Promise((resolve) => { land = () => resolve(zalo(action)); }); };
    return async () => { land(); await new Promise((resolve) => setTimeout(resolve, 20)); };
  };
  const enableHanging = async (service: ActionService, ruleId: number, read: (read: ZaloReadCall) => Promise<unknown>) => {
    const item = await drafted("auto_reply.update", { rule_id: ruleId, enabled: true });
    expect((await run(item.id)).statusCode).toBe(202);
    const { params_hash: paramsHash } = (await query("SELECT params_hash FROM action_confirmations WHERE action_id = $1", [item.id])).rows[0] as { params_hash: string };
    await expect(service.run(item.id, "bot", read, { paramsHash })).rejects.toMatchObject({ unknown: true, item: { error: "timeout_unknown" } });
  };

  it("never says a rule is off while an earlier change may still switch it on", async () => {
    const service = new ActionService(database.pool, () => client, process.env, 50);
    const read = (read: ZaloReadCall) => client.read(read);
    const land = hangNext();
    await enableHanging(service, 1, read);
    // Danh sách còn ghi luật đang tắt: vẫn phải gửi lệnh tắt, và không được báo xong.
    const first = await drafted("auto_reply.disable", { rule_id: 1 });
    await expect(service.run(first.id, "bot", read)).rejects.toMatchObject({ unknown: true, item: { error: "auto_reply_unverified" } });
    expect(client.acts.at(-1)).toMatchObject({ name: "updateAutoReply", ruleId: 1, enabled: false });
    await land();
    expect(rules[0]!.enable).toBe(true);
    const second = await drafted("auto_reply.disable", { rule_id: 1 });
    expect(await service.run(second.id, "bot", read)).toMatchObject({ status: "done", result: { changed: true } });
    expect(rules[0]!.enable).toBe(false);
  });

  it("does not trust a list read while the hanging change was landing", async () => {
    const service = new ActionService(database.pool, () => client, process.env, 50);
    const land = hangNext();
    await enableHanging(service, 1, (read) => client.read(read));
    const off = await drafted("auto_reply.disable", { rule_id: 1 });
    let reads = 0;
    const read = async (read: ZaloReadCall) => { const list = await client.read(read); if (reads++ === 0) await land(); return list; };
    expect(await service.run(off.id, "bot", read)).toMatchObject({ status: "done", result: { changed: true } });
    expect(rules[0]!.enable).toBe(false);
  });

  it("does not trust a read-back taken while the hanging change was landing", async () => {
    const service = new ActionService(database.pool, () => client, process.env, 50);
    const land = hangNext();
    await enableHanging(service, 1, (read) => client.read(read));
    const off = await drafted("auto_reply.disable", { rule_id: 1 });
    let reads = 0;
    const read = async (read: ZaloReadCall) => { const list = await client.read(read); if (++reads === 2) await land(); return list; };
    await expect(service.run(off.id, "bot", read)).rejects.toMatchObject({ unknown: true, item: { error: "auto_reply_unverified" } });
    expect(rules[0]!.enable).toBe(true);
  });

  it("keeps other changes out until every hanging one has landed, but still turns off and deletes", async () => {
    const service = new ActionService(database.pool, () => client, process.env, 50);
    const read = (read: ZaloReadCall) => client.read(read);
    rules.push(rule(3, { scope: 0 }), rule(4, { enable: true }), rule(5));
    const waiting = await drafted("auto_reply.update", { rule_id: 3, enabled: true });
    const land = hangNext();
    await enableHanging(service, 1, read);
    for (const [action, id] of [["auto_reply.disable", 4], ["auto_reply.delete", 5]] as const) {
      const item = await drafted(action, { rule_id: id });
      await expect(service.run(item.id, "bot", read)).rejects.toMatchObject({ item: { error: "auto_reply_unverified" } });
    }
    expect(rules.find((item) => item.id === 4)!.enable).toBe(false);
    expect(rules.some((item) => item.id === 5)).toBe(false);
    // Tắt, xoá xong không được xoá dấu của lần ghi còn treo.
    await expect(service.run(waiting.id, "bot", read, { paramsHash: "x" })).rejects.toMatchObject({ name: "ActionAutoRepliesBusyError" });
    await land();
    await expect(service.run(waiting.id, "bot", read, { paramsHash: "x" })).rejects.not.toMatchObject({ name: "ActionAutoRepliesBusyError" });
  });

  it("turns off and deletes even when the action limits are used up or another rule looks odd", async () => {
    rules[0]!.enable = true;
    rules.push(rule(3, { scope: 9 }));
    await query("INSERT INTO zalo_actions (action, params, status, approved_at) SELECT 'quick_message.remove', '{}', 'done', now() FROM generate_series(1, 200)");
    expect((await run((await drafted("auto_reply.disable", { rule_id: 1 })).id)).json()).toMatchObject({ status: "done" });
    expect(rules[0]!.enable).toBe(false);
    expect((await run((await drafted("auto_reply.delete", { rule_id: 2 })).id)).json()).toMatchObject({ status: "done" });
    expect(rules.map((item) => item.id)).toEqual([1, 3]);
    rules = [rule(1)];
    expect(await approve((await drafted("auto_reply.create", base)).id)).toMatchObject({ status: "draft", error: "rate_limited" });
  });

  it("notices a changed rule even when Zalo keeps its modified time, and ignores leftover people", async () => {
    const draft = await drafted("auto_reply.update", { rule_id: 2, text: "Mới" });
    rules[1]!.enable = true;
    expect(await approve(draft.id)).toMatchObject({ status: "draft", error: "target_gone" });
    rules[0]!.uids = ["101"];
    expect((await approve((await drafted("auto_reply.update", { rule_id: 1, enabled: true })).id)).status).toBe("done");
    expect(asked()).not.toContain("Chị Lan");
  });

  it("refuses wrong params, unknown people, odd lists, and keys without the right", async () => {
    for (const [action, params] of [
      ["auto_reply.create", { ...base, to: "08:00" }], ["auto_reply.create", { ...base, from: "8:00" }], ["auto_reply.create", { ...base, text: "x".repeat(501) }],
      ["auto_reply.create", { ...base, text: "a\u202Eb" }], ["auto_reply.create", { ...base, text: "a\u200Bb" }], ["auto_reply.create", { ...base, text: "a\rb" }],
      ["auto_reply.create", { ...base, text: "a\u200Db" }], ["auto_reply.create", { ...base, text: "a\u3164b" }], ["auto_reply.create", { ...base, text: "a\u2800b" }],
      ["auto_reply.create", { ...base, audience: "only" }], ["auto_reply.create", { ...base, thread_ids: ["101"] }], ["auto_reply.create", { ...base, audience: "only", thread_ids: ["103"] }],
      ["auto_reply.create", { ...base, audience: "only", thread_ids: ["999"] }], ["auto_reply.create", { ...base, audience: "only", thread_ids: ["101", "101"] }],
      ["auto_reply.update", { rule_id: 2 }], ["auto_reply.update", { rule_id: 2, from: "08:00" }], ["auto_reply.update", { rule_id: 2, thread_ids: ["101"] }], ["auto_reply.update", { rule_id: 77, enabled: true }],
      ["auto_reply.disable", { rule_id: 2, enabled: true }],
    ] as const) expect((await create(action, params)).statusCode, JSON.stringify(params)).toBe(400);
    rules[1]!.recurrence = ["RRULE:FREQ=WEEKLY;"];
    expect((await create("auto_reply.update", { rule_id: 2, enabled: true })).statusCode).toBe(400);
    Object.assign(rules[1]!, { recurrence: ["RRULE:FREQ=DAILY;"], content: "a\u202Eb" });
    expect((await create("auto_reply.update", { rule_id: 2, enabled: true })).statusCode).toBe(400);
    rules[1]!.scope = 9;
    expect((await create("auto_reply.update", { rule_id: 1, enabled: true })).statusCode).toBe(400);
    rules = [rule(1)];
    for (const key of [keys.outbox, keys.tagged]) expect((await create("auto_reply.create", base, key)).statusCode).toBe(403);
    expect((await create("auto_reply.disable", { rule_id: 1 }, keys.tagged)).statusCode).toBe(403);
    expect(client.acts).toEqual([]);
    const item = await drafted("auto_reply.update", { rule_id: 1, enabled: true });
    await expect(new ActionService(database.pool, () => client).run(item.id, "bot", async () => null)).rejects.toBeInstanceOf(ActionNeedsConfirmError);
  });
});
