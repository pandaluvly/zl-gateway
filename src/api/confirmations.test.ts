// Xác nhận việc nặng (spec 2026-12-23): chủ tài khoản đồng ý ở kênh riêng thì gateway mới chạy, đúng một lần.
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionNeedsConfirmError, ActionService } from "../actions/index.js";
import { confirmText, ConfirmTooLongError, oneLine, summarize } from "../actions/heavy.js";
import { createKey, revokeKey } from "../admin.js";
import { confirmInTerminal } from "../confirm/cli.js";
import type { ConfirmSettings } from "../confirm/settings.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const OWNER = "777";
const CHAT = "-100500";
const TOKEN = "1:FAKE-CONFIRM-TOKEN";
const telegramSettings = (receive: "poll" | "relay"): ConfirmSettings => ({ channel: "telegram", telegram: { botToken: TOKEN, chatId: CHAT, ownerId: OWNER, receive } });

type Sent = { method: string; body: Record<string, unknown> };
type Item = { id: string; status: string; error: string | null; approved_by: string | null; confirm?: { channel: string; expires_at: string } };

describe("the confirmation text", () => {
  it("cannot be spoofed with line breaks or control characters in a chat or key name", () => {
    expect(oneLine("Nhóm\nNơi: cả tài khoản\u2028\u202Ex")).toBe("Nhóm Nơi: cả tài khoản x");
    const text = summarize({ id: "5", action: "confirm.test", params: {}, thread_id: "g", thread_name: "A\nHết hạn", thread_type: "group" }, "bot\nx", 10);
    expect(text.split("\n")).toEqual(["Cần xác nhận việc số 5", "", "Thử nút xác nhận. Không đổi gì trên Zalo.", "", "Nơi: nhóm “A Hết hạn” (mã …g)", "App xin: bot x", "Hết hạn sau 10 phút."]);
  });
});

describe("the confirmation text of a long or hostile description", () => {
  const text = (lines: string[]) => confirmText({ id: "1", lines, irreversible: true, thread: { id: "123456789", name: "Bếp", type: "group" }, keyName: "bot", minutes: 10 });
  it("cleans every line, and refuses instead of hiding part of what the owner approves", () => {
    expect(text(["a\nNơi: cả tài khoản", "x".repeat(2900)]).split("\n")).toEqual(["Cần xác nhận việc số 1", "", "a Nơi: cả tài khoản", "x".repeat(2900), "",
      "Nơi: nhóm “Bếp” (mã …456789)", "App xin: bot", "Không hoàn tác được.", "Hết hạn sau 10 phút."]);
    expect(text(["😀".repeat(1400)])).toContain("😀".repeat(1400));
    for (const lines of [["x".repeat(5000)], ["😀".repeat(1600)], Array.from({ length: 50 }, () => "x".repeat(200))]) expect(() => text(lines)).toThrow(ConfirmTooLongError);
  });
});

describe.skipIf(!testDatabaseUrl)("API v1 confirmations", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let connected = true;
  let sent: Sent[] = [];
  let telegram: (method: string, body: Record<string, unknown>) => Response | Promise<Response>;
  const keys = { bot: "", outbox: "", tagged: "" };
  const servers: FastifyInstance[] = [];

  const ok = (result: unknown = true) => new Response(JSON.stringify({ ok: true, result }));
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const method = String(url).split("/").at(-1)!;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (method !== "getUpdates") sent.push({ method, body });
    return telegram(method, body);
  }) as unknown as typeof fetch;
  const start = async (confirm?: ConfirmSettings): Promise<FastifyInstance> => {
    const built = buildServer({ pool: database.pool, encryptionKey: Buffer.alloc(32, 7), listenerStatus: () => "connected", zaloClient: () => connected ? client : null,
      zaloReader: () => (call) => client.read(call), confirmFetch: fakeFetch, ...(confirm ? { confirm } : {}) });
    await built.ready();
    servers.push(built);
    return built;
  };
  const call = (method: "GET" | "POST", url: string, payload?: object, key = keys.bot, on = server) =>
    on.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const codeOf = (response: { json: () => unknown }) => (response.json() as { error: { code: string } }).error.code;
  const draft = async (on = server) => {
    const response = await call("POST", "/v1/actions", { action: "confirm.test" }, keys.bot, on);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Item>().id;
  };
  const run = (id: string, on = server, key = keys.bot) => call("POST", `/v1/actions/${id}/run`, { confirm: true }, key, on);
  const asked = async (on = server) => {
    const id = await draft(on);
    const response = await run(id, on);
    expect(response.statusCode, response.body).toBe(202);
    return { id, response };
  };
  const buttons = () => {
    const markup = sent.filter(({ method }) => method === "sendMessage").at(-1)!.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
    const [yes, no] = markup.inline_keyboard[0]!;
    return { yes: yes!.callback_data, no: no!.callback_data };
  };
  const press = (data: string, user: string = OWNER, chat: string = CHAT, key = keys.bot, id = "cb-1") =>
    call("POST", "/v1/confirmations", { callback_query_id: id, callback_data: data, user_id: user, chat_id: chat }, key);
  const itemOf = async (id: string) => (await query("SELECT status, error, approved_by FROM zalo_actions WHERE id = $1", [id])).rows[0] as Item;
  const settled = (id: string, status: string) => vi.waitFor(async () => { expect((await itemOf(id)).status).toBe(status); }, 5000);
  const lastEdit = () => sent.filter(({ method }) => method === "editMessageText").at(-1)?.body.text as string | undefined;

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "confirmations");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    keys.outbox = (await createKey(database.pool, { name: "outbox", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.tagged = (await createKey(database.pool, { name: "tagged", all: false, tags: ["bep"], threadIds: [], canManage: true })).key;
  });
  beforeEach(async () => {
    await query("TRUNCATE action_confirmations, label_backups, action_files, zalo_actions RESTART IDENTITY");
    await query("DELETE FROM access_log");
    await query("DELETE FROM api_keys WHERE name = 'bot'");
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canManage: true })).key;
    client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    connected = true;
    sent = [];
    telegram = (method) => ok(method === "sendMessage" ? { message_id: 55 } : true);
    vi.stubEnv("SEND_MODE", "approve");
    server = await start(telegramSettings("relay"));
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((item) => item.close()));
    vi.unstubAllEnvs();
  });
  afterAll(async () => { await database?.drop(); });

  it("asks the owner first, then runs exactly once after the owner agrees, and shows the result in the same message", async () => {
    const { id, response } = await asked();
    expect(response.json<Item>()).toMatchObject({ id, status: "waiting_confirm", confirm: { channel: "telegram" } });
    expect(sent[0]).toMatchObject({ method: "sendMessage", body: { chat_id: CHAT } });
    expect(String(sent[0]!.body.text)).toContain("App xin: bot");
    expect((await itemOf(id)).approved_by).toBeNull();

    const pressed = await press(buttons().yes);
    expect(pressed.json()).toEqual({ result: "accepted", message: "Đã đồng ý, đang chạy." });
    await settled(id, "done");
    expect((await itemOf(id)).approved_by).toBe("confirm:telegram");
    await vi.waitFor(() => { expect(lastEdit()).toContain("Đã làm xong."); });
    expect(client.acts).toEqual([]);
    for (const data of [buttons().yes, buttons().no]) expect((await press(data)).json()).toMatchObject({ result: "expired" });
    expect(codeOf(await run(id))).toBe("invalid_state");
  });

  it("never returns or stores the one-time code", async () => {
    const { id, response } = await asked();
    const nonce = buttons().yes.split(":")[2]!;
    expect(nonce).toHaveLength(22);
    const seen = [response.body, (await call("GET", `/v1/actions/${id}`)).body, (await call("GET", "/v1/actions")).body,
      JSON.stringify((await query("SELECT * FROM action_confirmations")).rows), JSON.stringify((await query("SELECT * FROM access_log")).rows)];
    for (const text of seen) expect(text).not.toContain(nonce);
    expect(response.body).not.toContain("message_id");
  });

  it("changes nothing when someone else presses, in another chat, or with a made-up code", async () => {
    const { id } = await asked();
    expect((await press(buttons().yes, "778")).json()).toMatchObject({ result: "not_owner" });
    expect((await press(buttons().yes, OWNER, "-100501")).json()).toMatchObject({ result: "not_owner" });
    expect((await press(`zg:y:${"A".repeat(22)}`)).json()).toMatchObject({ result: "expired" });
    expect((await press("other-app:1")).json()).toMatchObject({ result: "not_ours" });
    expect((await itemOf(id)).status).toBe("waiting_confirm");
    await press(buttons().yes);
    await settled(id, "done");
  });

  it("does not run when the owner declines, when the request expires, or when the app withdraws it", async () => {
    const declined = await asked();
    expect((await press(buttons().no)).json()).toMatchObject({ result: "declined" });
    expect(await itemOf(declined.id)).toMatchObject({ status: "rejected", error: "confirm_declined" });

    const late = await asked();
    await query("UPDATE action_confirmations SET expires_at = now() - interval '1 second' WHERE action_id = $1", [late.id]);
    expect((await press(buttons().yes)).json()).toMatchObject({ result: "expired" });
    await vi.waitFor(async () => { expect(await itemOf(late.id)).toMatchObject({ status: "rejected", error: "confirm_expired" }); }, 8000);

    const withdrawn = await asked();
    expect((await call("POST", `/v1/actions/${withdrawn.id}/reject`)).statusCode).toBe(200);
    expect((await press(buttons().yes)).json()).toMatchObject({ result: "expired" });
    expect((await itemOf(withdrawn.id)).status).toBe("rejected");
  }, 15_000);

  it("refuses to run when the content changed after the owner was asked", async () => {
    const { id } = await asked();
    await query("UPDATE zalo_actions SET params = '{\"x\": 1}' WHERE id = $1", [id]);
    await press(buttons().yes);
    await vi.waitFor(async () => { expect(await itemOf(id)).toMatchObject({ status: "draft", error: "target_gone", approved_by: null }); }, 5000);
    await vi.waitFor(() => { expect(lastEdit()).toContain("Không có gì thay đổi trên Zalo."); });
  });

  it("checks SEND_MODE, the listener and the key again after the owner agrees", async () => {
    for (const [change, code] of [
      [() => { vi.stubEnv("SEND_MODE", "off"); }, "send_disabled"], [() => { connected = false; }, "zalo_unavailable"], [() => revokeKey(database.pool, "bot"), "key_gone"],
    ] as const) {
      vi.stubEnv("SEND_MODE", "approve");
      connected = true;
      const { id } = await asked();
      const data = buttons().yes;
      await change();
      // Key đã thu hồi không chuyển lượt bấm được nữa: ghi câu trả lời như app khác chuyển.
      const relay = (await createKey(database.pool, { name: `relay-${code}`, all: true, tags: [], threadIds: [], canManage: true })).key;
      expect((await press(data, OWNER, CHAT, relay)).json()).toMatchObject({ result: "accepted" });
      await vi.waitFor(async () => { expect(await itemOf(id)).toMatchObject({ status: "draft", error: code }); }, 5000);
    }
  });

  it("puts the action back to draft when Telegram does not take the request, without using up the daily limit", async () => {
    telegram = () => new Response(JSON.stringify({ ok: false }), { status: 400 });
    const id = await draft();
    const response = await run(id);
    expect(response.statusCode).toBe(503);
    expect(codeOf(response)).toBe("confirm_unavailable");
    expect((await itemOf(id)).status).toBe("draft");
    telegram = () => ok({ message_id: 1 });
    for (let index = 0; index < 10; index += 1) await asked();
    const over = await run(await draft());
    expect(over.statusCode).toBe(429);
  });

  it("needs the manage permission, and keeps heavy actions closed when no channel is set", async () => {
    expect((await call("POST", "/v1/actions", { action: "confirm.test" }, keys.outbox)).statusCode).toBe(403);
    expect((await call("POST", "/v1/actions", { action: "confirm.test" }, keys.tagged)).statusCode).toBe(403);
    const id = await draft();
    expect((await run(id, server, keys.outbox)).statusCode).toBe(403);
    expect((await press("zg:y:x", OWNER, CHAT, keys.outbox)).statusCode).toBe(403);
    const closed = await start();
    expect(codeOf(await call("POST", "/v1/actions", { action: "confirm.test" }, keys.bot, closed))).toBe("confirm_off");
    expect(codeOf(await run(id, closed))).toBe("confirm_off");
    expect(codeOf(await call("POST", "/v1/confirmations", { callback_query_id: "1", callback_data: "x", user_id: OWNER, chat_id: CHAT }, keys.bot, closed))).toBe("confirm_off");
    expect((await itemOf(id)).status).toBe("draft");
  });

  it("the action service itself refuses a heavy action without a confirmation", async () => {
    const id = await draft();
    const service = new ActionService(database.pool, () => client);
    await expect(service.run(id, "bot", async () => null)).rejects.toBeInstanceOf(ActionNeedsConfirmError);
    expect((await itemOf(id)).status).toBe("draft");
  });

  it("closes an action whose gateway stopped between the answer and the run", async () => {
    const { id } = await asked();
    await query("UPDATE action_confirmations SET status = 'used', used_at = now() - interval '11 minutes' WHERE action_id = $1", [id]);
    await vi.waitFor(async () => { expect(await itemOf(id)).toMatchObject({ status: "rejected", error: "confirm_interrupted" }); }, 8000);
  }, 10_000);

  it("poll mode reads the press itself, and refuses forwarded presses", async () => {
    const polling = await start(telegramSettings("poll"));
    let updates: unknown[] = [];
    const offsets: unknown[] = [];
    telegram = async (method, body) => {
      if (method !== "getUpdates") return ok(method === "sendMessage" ? { message_id: 9 } : true);
      offsets.push(body.offset);
      expect(body.allowed_updates).toEqual(["callback_query"]);
      const batch = updates;
      updates = [];
      if (batch.length === 0) await new Promise((resolve) => { setTimeout(resolve, 20); });
      return ok(batch);
    };
    const { id } = await asked(polling);
    const update = (update_id: number, user: number) => ({ update_id, callback_query: { id: `cb-${update_id}`, data: buttons().yes, from: { id: user }, message: { chat: { id: Number(CHAT) } } } });
    updates = [update(70, 1), update(71, Number(OWNER))];
    await vi.waitFor(async () => { expect((await itemOf(id)).status).toBe("done"); }, 8000);
    const answers = sent.filter(({ method }) => method === "answerCallbackQuery").map(({ body }) => body);
    expect(answers).toEqual([{ callback_query_id: "cb-70", text: "Chỉ chủ tài khoản bấm được." }, { callback_query_id: "cb-71", text: "Đã đồng ý, đang chạy." }]);
    expect(offsets[0]).toBeUndefined();
    // Đợt sau bắt đầu lại từ đầu: Telegram có thể đếm lại mã cập nhật từ số nhỏ hơn.
    const second = await asked(polling);
    updates = [update(3, Number(OWNER))];
    await vi.waitFor(async () => { expect((await itemOf(second.id)).status).toBe("done"); }, 8000);
    expect(codeOf(await call("POST", "/v1/confirmations", { callback_query_id: "1", callback_data: "x", user_id: OWNER, chat_id: CHAT }, keys.bot, polling))).toBe("confirm_off");
  }, 20_000);

  it("cli mode: the owner reads the request, types the answer, and the running gateway does it", async () => {
    const local = await start({ channel: "cli" });
    const { id } = await asked(local);
    const terminal = async (answer: string, action: string | undefined = id) => {
      const lines: string[] = [];
      const code = await confirmInTerminal(database.pool, action, { print: (line) => { lines.push(line); }, ask: async () => answer, sleep: () => new Promise((resolve) => { setTimeout(resolve, 100); }) });
      return { code, text: lines.join("\n") };
    };
    expect((await terminal("", undefined)).text).toContain("Thử nút xác nhận");
    expect((await terminal("y")).code).toBe(1);
    expect((await itemOf(id)).status).toBe("waiting_confirm");
    const agreed = await terminal("dong y");
    expect(agreed).toMatchObject({ code: 0 });
    expect(agreed.text).toContain("Đã làm xong.");
    expect((await itemOf(id)).approved_by).toBe("confirm:cli");
    expect((await terminal("dong y")).code).toBe(1);
    const other = await asked(local);
    expect((await terminal("bo", other.id)).code).toBe(0);
    expect((await itemOf(other.id)).status).toBe("rejected");
    expect(sent).toEqual([]);
  }, 12_000);

  it("takes no forwarded press that Telegram does not know, even with the right code, owner and key", async () => {
    const { id } = await asked();
    telegram = (method) => method === "answerCallbackQuery" ? new Response(JSON.stringify({ ok: false }), { status: 400 }) : ok({ message_id: 55 });
    expect((await press(buttons().yes, OWNER, CHAT, keys.bot, "made-up")).json()).toMatchObject({ result: "unverified" });
    expect((await itemOf(id)).status).toBe("waiting_confirm");
    expect((await call("POST", "/v1/confirmations", { callback_data: buttons().yes, user_id: OWNER, chat_id: CHAT })).statusCode).toBe(400);
  });

  it("runs once when presses arrive together, and says what really happened on Zalo", async () => {
    const calls = vi.spyOn(ActionService.prototype as unknown as { calls: () => Promise<unknown[]> }, "calls");
    try {
      const lock = (pollId: number) => ({ name: "lockPoll", pollId });
      for (const [plan, script, status, text] of [
        [[lock(1)], async () => ({}), "done", "Đã làm xong."],
        [[lock(1)], async () => { throw Object.assign(new Error("no"), { code: 114 }); }, "failed", "Zalo không nhận"],
        [[lock(1)], async () => { throw new Error("unreadable reply"); }, "failed", "Chưa rõ kết quả"],
        [[lock(1), lock(2)], async (action: { pollId: number }) => { if (action.pollId === 2) throw Object.assign(new Error("no"), { code: 114 }); return {}; }, "failed", "Mới làm được một phần"],
        // Lệnh đầu xong mà Zalo trả rỗng: vẫn là làm được một phần.
        [[lock(1), lock(2)], async (action: { pollId: number }) => { if (action.pollId === 2) throw Object.assign(new Error("no"), { code: 114 }); return undefined; }, "failed", "Mới làm được một phần"],
      ] as const) {
        calls.mockResolvedValue([...plan]);
        client.acts.length = 0;
        client.actScript = script as never;
        const { id } = await asked();
        const results = (await Promise.all([1, 2, 3, 4].map(() => press(buttons().yes)))).map((response) => response.json<{ result: string }>().result);
        expect(results.filter((result) => result === "accepted")).toHaveLength(1);
        await settled(id, status);
        await vi.waitFor(() => { expect(lastEdit()).toContain(`Việc số ${id}\n`); expect(lastEdit()).toContain(text); }, 5000);
        expect(client.acts).toHaveLength(plan.length);
      }
    } finally {
      calls.mockRestore();
    }
  }, 20_000);

  it("finishes the Telegram message of a request that a stopped gateway left behind", async () => {
    const { id } = await asked();
    await query("UPDATE action_confirmations SET status = 'used', used_at = now() WHERE action_id = $1", [id]);
    await query("UPDATE zalo_actions SET status = 'failed', error = 'interrupted_unknown' WHERE id = $1", [id]);
    await vi.waitFor(() => { expect(lastEdit()).toContain("Chưa rõ kết quả"); }, 8000);
    expect(sent.filter(({ method }) => method === "editMessageText")).toHaveLength(1);
  }, 10_000);

  it("tries again later when Telegram fails while the result is being shown, and stops once it is shown", async () => {
    const { id } = await asked();
    let down = true;
    telegram = (method) => method === "editMessageText" && down ? new Response("{}", { status: 502 }) : ok(true);
    await press(buttons().yes);
    await settled(id, "done");
    const row = async () => (await query("SELECT settled_at, settle_attempts, settle_after > now() + interval '5 seconds' AS later FROM action_confirmations WHERE action_id = $1", [id])).rows[0];
    await vi.waitFor(async () => { expect(await row()).toEqual({ settled_at: null, settle_attempts: 1, later: true }); }, 5000);
    down = false;
    await query("UPDATE action_confirmations SET settle_after = now() WHERE action_id = $1", [id]);
    await vi.waitFor(async () => { expect((await row()).settled_at).not.toBeNull(); }, 8000);
    expect(lastEdit()).toContain("Đã làm xong.");
  }, 15_000);

  it("does not run for a key whose scope no longer covers account-wide actions", async () => {
    const { id } = await asked();
    await query("UPDATE api_keys SET scope_all = false, scope_tags = '{bep}' WHERE name = 'bot'");
    await press(buttons().yes);
    await vi.waitFor(async () => { expect(await itemOf(id)).toMatchObject({ status: "draft", error: "key_gone" }); }, 5000);
  });

  it("the cli cannot answer a Telegram request", async () => {
    const { id } = await asked();
    expect(await confirmInTerminal(database.pool, id, { print: () => undefined, ask: async () => "dong y", sleep: async () => undefined })).toBe(1);
    expect((await itemOf(id)).status).toBe("waiting_confirm");
  });
});
