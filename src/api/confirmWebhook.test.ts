// Kênh xác nhận webhook (spec 2026-12-28): app cầu nối nhận câu hỏi, ký câu trả lời; có API key mà không có khoá thì không đồng ý thay được.
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import type { ConfirmSettings } from "../confirm/settings.js";
import { signAnswer } from "../confirm/webhook.js";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient } from "../zalo/client.js";
import { buildServer } from "./server.js";
import { signV2 } from "./webhooks.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const URL_ = "http://confirm-bridge:3000/zalo";
const SECRET = "test-secret-test-secret-test-secret";
const SETTINGS: ConfirmSettings = { channel: "webhook", webhook: { url: URL_, secret: SECRET } };

type Body = { event_type: string; confirmation: Record<string, string> };

describe.skipIf(!testDatabaseUrl)("the webhook confirmation channel", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let key = "";
  let received: Body[] = [];
  let bridge: (body: Body) => Response | Promise<Response>;
  const servers: FastifyInstance[] = [];

  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const bridgeFetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const raw = String(init.body);
    expect(url).toBe(URL_);
    expect(init.redirect).toBe("manual");
    expect(headers["X-Webhook-Signature-V2"]).toBe(signV2(SECRET, headers["X-Webhook-Timestamp"]!, raw));
    const body = JSON.parse(raw) as Body;
    received.push(body);
    return bridge(body);
  }) as unknown as typeof fetch;
  const start = async (confirm: ConfirmSettings): Promise<FastifyInstance> => {
    const client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    const built = buildServer({ pool: database.pool, encryptionKey: Buffer.alloc(32, 7), listenerStatus: () => "connected", zaloClient: () => client,
      zaloReader: () => (call) => client.read(call), confirmFetch: bridgeFetch, confirm });
    await built.ready();
    servers.push(built);
    return built;
  };
  const call = (method: "GET" | "POST", url: string, payload?: object) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const drafted = async () => (await call("POST", "/v1/actions", { action: "confirm.test" })).json<{ id: string }>().id;
  const run = (id: string) => call("POST", `/v1/actions/${id}/run`, { confirm: true });
  const asked = async () => {
    const id = await drafted();
    const response = await run(id);
    expect(response.statusCode, response.body).toBe(202);
    const question = received.filter((body) => body.event_type === "confirmation.requested").at(-1)!.confirmation;
    return { id, response, question, code: question.code! };
  };
  const now = () => String(Math.floor(Date.now() / 1000));
  const signed = (code: string, answer: string, timestamp = now(), secret = SECRET) => ({ code, answer, timestamp, signature: signAnswer(secret, timestamp, code, answer) });
  // Cố ý không gửi API key.
  const reply = (payload: object, on = server) => on.inject({ method: "POST", url: "/v1/confirmations/answer", payload });
  const statusOf = async (id: string) => (await query("SELECT status, error, approved_by FROM zalo_actions WHERE id = $1", [id])).rows[0] as { status: string; error: string | null; approved_by: string | null };
  const closed = (actionId: string) => received.filter((body) => body.event_type === "confirmation.closed" && body.confirmation.action_id === actionId).map((body) => body.confirmation);

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "confirm_webhook");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    key = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canManage: true })).key;
  });
  beforeEach(async () => {
    await query("TRUNCATE action_confirmations, label_backups, action_files, zalo_actions RESTART IDENTITY");
    received = [];
    bridge = () => new Response(null, { status: 204 });
    vi.stubEnv("SEND_MODE", "approve");
    server = await start(SETTINGS);
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((item) => item.close()));
    vi.unstubAllEnvs();
  });
  afterAll(async () => { await database?.drop(); });

  it("sends the whole question, runs once after a signed approval, and reports the result", async () => {
    const { id, response, question, code } = await asked();
    expect(response.json()).toMatchObject({ status: "waiting_confirm", confirm: { channel: "webhook" } });
    expect(question).toMatchObject({ action_id: id });
    expect(question.text).toContain("App xin: bot");
    expect(Date.parse(question.expires_at!)).toBeGreaterThan(Date.now());

    const answers = await Promise.all([1, 2, 3].map(() => reply(signed(code, "approve"))));
    expect(answers.map((item) => item.json<{ result: string }>().result).sort()).toEqual(["accepted", "expired", "expired"]);
    await vi.waitFor(async () => { expect(await statusOf(id)).toMatchObject({ status: "done", approved_by: "confirm:webhook" }); }, 5000);
    await vi.waitFor(() => { expect(closed(id)).toEqual([{ id: question.id, action_id: id, status: "finished", action_status: "done", text: "Đã làm xong." }]); }, 5000);
    expect((await reply(signed(code, "decline"))).json()).toMatchObject({ result: "expired" });
  });

  it("never shows the code to the app that asked, and stores only its hash", async () => {
    const { id, response, code } = await asked();
    const seen = [response.body, (await call("GET", `/v1/actions/${id}`)).body, JSON.stringify((await query("SELECT * FROM action_confirmations")).rows), JSON.stringify((await query("SELECT * FROM access_log")).rows)];
    for (const text of seen) expect(text).not.toContain(code);
  });

  it("refuses an answer that is unsigned, altered, old, or signed with something else, even with the right code", async () => {
    const { id, code } = await asked();
    const old = String(Math.floor(Date.now() / 1000) - 400);
    const ahead = String(Math.floor(Date.now() / 1000) + 400);
    for (const payload of [signed(code, "approve", now(), key), { ...signed(code, "decline"), answer: "approve" }, signed(code, "approve", old), signed(code, "approve", ahead),
      { ...signed(code, "approve"), signature: "0".repeat(64) }]) {
      const response = await reply(payload);
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: "bad_signature" } });
    }
    expect((await reply({ code, answer: "approve", timestamp: now() })).statusCode).toBe(400);
    expect((await reply({ ...signed(code, "approve"), extra: 1 })).statusCode).toBe(400);
    // Có key đủ quyền cũng không thay được chữ ký.
    expect((await call("POST", "/v1/confirmations/answer", { ...signed(code, "approve"), signature: "0".repeat(64) })).statusCode).toBe(401);
    expect((await call("POST", "/v1/confirmations", { callback_query_id: "1", callback_data: `zg:y:${code}`, user_id: "1", chat_id: "1" })).statusCode).toBe(409);
    expect((await reply(signed("A".repeat(22), "approve"))).json()).toMatchObject({ result: "expired" });
    expect((await statusOf(id)).status).toBe("waiting_confirm");
  });

  it("tells the bridge when the request was declined, withdrawn or expired, and runs nothing", async () => {
    const declined = await asked();
    expect((await reply(signed(declined.code, "decline"))).json()).toMatchObject({ result: "declined" });
    expect(await statusOf(declined.id)).toMatchObject({ status: "rejected", error: "confirm_declined" });
    const withdrawn = await asked();
    await call("POST", `/v1/actions/${withdrawn.id}/reject`);
    expect((await reply(signed(withdrawn.code, "approve"))).json()).toMatchObject({ result: "expired" });
    const late = await asked();
    await query("UPDATE action_confirmations SET expires_at = now() - interval '1 second' WHERE action_id = $1", [late.id]);
    expect((await reply(signed(late.code, "approve"))).json()).toMatchObject({ result: "expired" });
    await vi.waitFor(() => {
      expect([declined.id, withdrawn.id, late.id].map((id) => closed(id).map((item) => item.status))).toEqual([["declined"], ["cancelled"], ["expired"]]);
    }, 8000);
  }, 12_000);

  it("goes back to draft when the bridge does not take the question, and its code is dead", async () => {
    for (const failing of [() => new Response("no", { status: 500 }), () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com" } }), () => { throw new TypeError("fetch failed"); }]) {
      bridge = failing;
      const id = await drafted();
      const response = await run(id);
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: "confirm_unavailable" } });
      expect((await statusOf(id)).status).toBe("draft");
      expect((await reply(signed(received.at(-1)!.confirmation.code!, "approve"))).json()).toMatchObject({ result: "expired" });
      expect((await statusOf(id)).status).toBe("draft");
    }
  });

  it("still reports the result when the bridge answered but its reply to the question was lost", async () => {
    bridge = async (body) => {
      if (body.event_type !== "confirmation.requested") return new Response(null, { status: 204 });
      expect((await reply(signed(body.confirmation.code!, "approve"))).json()).toMatchObject({ result: "accepted" });
      throw new TypeError("socket closed");
    };
    const id = await drafted();
    expect((await run(id)).statusCode).toBe(202);
    await vi.waitFor(() => { expect(closed(id)).toMatchObject([{ status: "finished", action_status: "done" }]); }, 8000);
  }, 10_000);

  it("sends the result again when the bridge was down", async () => {
    const { id, code } = await asked();
    bridge = () => new Response(null, { status: 503 });
    await reply(signed(code, "approve"));
    await vi.waitFor(() => { expect(closed(id)).toHaveLength(1); }, 5000);
    const settled = async () => (await query("SELECT settled_at FROM action_confirmations WHERE action_id = $1", [id])).rows[0].settled_at as Date | null;
    expect(await settled()).toBeNull();
    bridge = () => new Response(null, { status: 200 });
    await query("UPDATE action_confirmations SET settle_after = now() WHERE action_id = $1", [id]);
    await vi.waitFor(async () => { expect(await settled()).not.toBeNull(); }, 8000);
    expect(closed(id)).toHaveLength(2);
  }, 15_000);

  it("is closed when another channel is set", async () => {
    const { id, code } = await asked();
    for (const confirm of [{ channel: "cli" }, { channel: "off" }] as const) {
      expect((await reply(signed(code, "approve"), await start(confirm))).statusCode).toBe(404);
    }
    expect((await statusOf(id)).status).toBe("waiting_confirm");
  });
});
