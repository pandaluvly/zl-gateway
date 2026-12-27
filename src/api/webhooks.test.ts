import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey, revokeKey } from "../admin.js";
import { MessageStore } from "../listener/store.js";
import { createTestDatabase } from "../test/database.js";
import { messageFixture } from "../test/zcaFixtures.js";
import { createWebhookSecret, WebhookDispatcher, type Sender } from "./webhooks.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 9);

describe.skipIf(!testDatabaseUrl)("WebhookDispatcher", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  const query = <Row extends object>(sql: string, params?: unknown[]) => database.pool.query<Row>(sql, params);
  const send = vi.fn<Sender>();
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined);
  const resolve = vi.fn(async () => [{ address: "10.9.9.9", family: 4 }]);
  const dispatcher = () => new WebhookDispatcher(database.pool, encryptionKey, { send, sleep, resolve });

  /** Không truyền `events` thì dùng mặc định của cột (webhook cũ: chỉ message.created). */
  const addWebhook = async (keyName: string, filter: object = {}, events?: string[]) => {
    const secret = createWebhookSecret(encryptionKey);
    const result = await query<{ id: string }>(
      `INSERT INTO webhooks (key_id,url,thread_filter,secret_ciphertext,secret_iv,secret_tag${events ? ",events" : ""})
       SELECT id,'http://hook.internal/in',$2,$3,$4,$5${events ? ",$6" : ""} FROM api_keys WHERE name=$1 RETURNING id::text AS id`,
      [keyName, filter, secret.ciphertext, secret.iv, secret.tag, ...(events ? [events] : [])],
    );
    return { id: result.rows[0]?.id ?? "", secret: secret.secret };
  };

  /** Lưu qua store thật, như listener làm. */
  const receive = async (target: WebhookDispatcher, msgId: string, threadId: string) => {
    const store = new MessageStore(database.pool, 1, {} as never, undefined, (id) => target.publish(id));
    vi.spyOn(store, "queueInfo").mockImplementation(() => undefined);
    await store.saveMessage(messageFixture({ msgId, uidFrom: "u1", dName: "Đức", ts: "1765000000000", content: "Công việc" }, threadId));
    await target.idle();
  };
  const delivered = () => send.mock.calls.map(([, body]) => (JSON.parse(body) as { message: { msg_id: string } }).message.msg_id);

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "phase4_hooks");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    await query("INSERT INTO tags (name) VALUES ('bep'),('bep-noibo'),('gia-dinh')");
    for (const [id, tag] of [["g-bep", "bep"], ["g-noibo", "bep-noibo"], ["g-family", "gia-dinh"]]) {
      await query("INSERT INTO threads (id,account_id,type) VALUES ($1,1,'group')", [id]);
      await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
    }
    await createKey(database.pool, { name: "bep", all: false, tags: ["bep", "bep-noibo"], threadIds: [] });
    await createKey(database.pool, { name: "hermes", all: true, tags: [], threadIds: [], canReadEvents: true });
  });

  beforeEach(async () => {
    await query("DELETE FROM webhooks");
    await query("TRUNCATE api_events RESTART IDENTITY");
    await query("UPDATE api_keys SET revoked_at=NULL");
    send.mockReset().mockResolvedValue(200);
    sleep.mockClear();
    resolve.mockClear();
  });

  afterAll(async () => { await database?.drop(); });

  it("posts a signed message once, without raw, and records the status", async () => {
    const webhook = await addWebhook("bep");
    const target = dispatcher();
    await receive(target, "d1", "g-bep");
    await receive(target, "d1", "g-bep"); // Zalo gửi lại tin cũ
    expect(send).toHaveBeenCalledOnce();

    const [to, body, headers] = send.mock.calls[0] ?? [];
    expect(to?.address).toBe("10.9.9.9");
    expect(JSON.parse(body ?? "")).toEqual({
      event_type: "message.created",
      event: "message.created",
      message: { msg_id: "d1", thread_id: "g-bep", sender_uid: "u1", sender_name: "Đức", ts: "2025-12-06T05:46:40.000Z", type: "text", text: "Công việc", attachment: null, recalled_at: null, transcript: null, quote: null, mentions: [], reactions: [] },
    });
    expect(headers?.["x-zg-signature"]).toBe(`sha256=${createHmac("sha256", webhook.secret).update(body ?? "").digest("hex")}`);
    expect(headers?.["x-zg-timestamp"]).toMatch(/^\d{10}$/);
    // Bộ V2 cùng timestamp, ký `<timestamp>.<thân>`.
    expect(headers?.["X-Webhook-Timestamp"]).toBe(headers?.["x-zg-timestamp"]);
    expect(headers?.["X-Webhook-Signature-V2"]).toBe(createHmac("sha256", webhook.secret).update(`${headers?.["X-Webhook-Timestamp"]}.${body}`).digest("hex"));
    expect(headers?.["X-Request-ID"]).toBe("msg-d1");
    await expect(query("SELECT last_status, last_delivery_at IS NOT NULL AS sent FROM webhooks")).resolves.toMatchObject({ rows: [{ last_status: 200, sent: true }] });
  });

  it("requires both the key scope and the webhook filter", async () => {
    await addWebhook("bep", { thread_ids: ["g-family"], tags: ["bep-noibo"] });
    const target = dispatcher();
    await receive(target, "s1", "g-family"); // khớp filter, ngoài phạm vi key
    await receive(target, "s2", "g-bep"); // trong phạm vi, ngoài filter
    await receive(target, "s3", "g-noibo");
    expect(delivered()).toEqual(["s3"]);
  });

  it("retries after 1s, 5s and 30s, then gives up", async () => {
    await addWebhook("bep");
    send.mockResolvedValueOnce(500).mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(302).mockResolvedValue(503);
    await receive(dispatcher(), "r1", "g-bep");
    expect(send).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 5000, 30_000]);
    await expect(query("SELECT last_status FROM webhooks")).resolves.toMatchObject({ rows: [{ last_status: 503 }] });
  });

  it("keeps messages of one webhook in order even when the first needs a retry", async () => {
    await addWebhook("bep");
    send.mockResolvedValueOnce(500).mockResolvedValue(200);
    const target = dispatcher();
    const store = new MessageStore(database.pool, 1, {} as never, undefined, (id) => target.publish(id));
    vi.spyOn(store, "queueInfo").mockImplementation(() => undefined);
    for (const msgId of ["o1", "o2"]) await store.saveMessage(messageFixture({ msgId, ts: "1765000000000", content: "x" }, "g-bep"));
    await target.idle();
    expect(delivered()).toEqual(["o1", "o1", "o2"]);
  });

  it("checks the address again at send time", async () => {
    await addWebhook("bep");
    resolve.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    await receive(dispatcher(), "x1", "g-bep");
    expect(send).not.toHaveBeenCalled();
    resolve.mockResolvedValue([{ address: "10.9.9.9", family: 4 }]);
  });

  it("stops retrying once the key is revoked", async () => {
    await addWebhook("bep");
    send.mockImplementation(async () => {
      await revokeKey(database.pool, "bep");
      return 500;
    });
    const target = dispatcher();
    await receive(target, "v1", "g-bep");
    await receive(target, "v2", "g-bep");
    expect(send).toHaveBeenCalledOnce();
  });

  describe("events", () => {
    const addEvent = async (type: string, threadId: string | null) =>
      (await query<{ id: string }>("INSERT INTO api_events (type,source,severity,title,thread_id,summary) VALUES ($1,'telegram-alert','urgent','Gấp',$2,'Tóm tắt') RETURNING id::text AS id", [type, threadId])).rows[0]?.id ?? "";
    const publish = async (target: WebhookDispatcher, id: string) => {
      target.publishEvent(id);
      await target.idle();
    };
    const sentTo = () => send.mock.calls.map(([, body, headers]) => ({
      body: JSON.parse(body) as { event_type: string; event: { id: string } }, request: headers["X-Request-ID"],
    }));

    it("goes only to webhooks subscribed to its type; old webhooks keep getting message.created only", async () => {
      await addWebhook("hermes", {}, ["reply.draft"]);
      await addWebhook("hermes", {}, ["alert.urgent", "message.created"]);
      await addWebhook("bep"); // webhook cũ, mặc định message.created
      const target = dispatcher();
      const urgent = await addEvent("alert.urgent", "g-bep");
      await publish(target, urgent);
      expect(sentTo()).toEqual([{ body: { event_type: "alert.urgent", event: expect.objectContaining({ id: urgent, type: "alert.urgent", thread_id: "g-bep", summary: "Tóm tắt" }) }, request: `evt-${urgent}` }]);
      send.mockClear();
      await receive(target, "e1", "g-bep");
      // Webhook cũ của bep và webhook hermes có message.created; webhook chỉ reply.draft không nhận.
      expect(send.mock.calls.map(([, body]) => JSON.parse(body) as object)).toEqual([
        expect.objectContaining({ event_type: "message.created", event: "message.created" }),
        expect.objectContaining({ event_type: "message.created", event: "message.created" }),
      ]);
      expect(send.mock.calls.map(([, , headers]) => headers["X-Request-ID"])).toEqual(["msg-e1", "msg-e1"]);
    });

    it("sends thread-less events only to scope_all keys, and thread events only within the key scope and filter", async () => {
      await addWebhook("hermes", {}, ["digest.morning", "alert.urgent"]);
      await addWebhook("hermes", { tags: ["bep-noibo"] }, ["digest.morning", "alert.urgent"]);
      await addWebhook("bep", {}, ["digest.morning", "alert.urgent"]);
      const target = dispatcher();
      const morning = await addEvent("digest.morning", null);
      await publish(target, morning);
      // Hai webhook của hermes (scope_all; thread_filter không lọc sự kiện không có thread), không tới bep.
      expect(sentTo().map(({ body }) => body.event.id)).toEqual([morning, morning]);
      send.mockClear();
      for (const thread of ["g-family", "g-bep", "g-noibo"]) await publish(target, await addEvent("alert.urgent", thread));
      const delivered = sentTo().map(({ body }) => (body.event as unknown as { thread_id: string }).thread_id);
      // hermes không lọc: cả ba; hermes lọc bep-noibo: g-noibo; bep: g-bep, g-noibo (g-family ngoài phạm vi).
      expect(delivered.sort()).toEqual(["g-bep", "g-bep", "g-family", "g-noibo", "g-noibo", "g-noibo"]);
    });

    it("signs V2 again at every attempt with a fresh timestamp", async () => {
      const webhook = await addWebhook("hermes", {}, ["alert.urgent"]);
      let now = 1_765_000_000_000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      send.mockImplementation(async () => {
        now += 7000;
        return send.mock.calls.length === 1 ? 500 : 200;
      });
      try {
        await publish(dispatcher(), await addEvent("alert.urgent", "g-bep"));
      } finally {
        clock.mockRestore();
      }
      expect(send).toHaveBeenCalledTimes(2);
      const attempts = send.mock.calls.map(([, body, headers]) => ({ body, timestamp: headers["X-Webhook-Timestamp"] ?? "", signature: headers["X-Webhook-Signature-V2"] }));
      expect(attempts.map(({ timestamp }) => timestamp)).toEqual(["1765000000", "1765000007"]);
      for (const { body, timestamp, signature } of attempts) {
        expect(signature).toBe(createHmac("sha256", webhook.secret).update(`${timestamp}.${body}`).digest("hex"));
      }
    });

    it("does not send an event that was removed before delivery", async () => {
      await addWebhook("hermes", {}, ["alert.urgent"]);
      const id = await addEvent("alert.urgent", "g-bep");
      await query("DELETE FROM api_events WHERE id=$1", [id]);
      await publish(dispatcher(), id);
      expect(send).not.toHaveBeenCalled();
    });
  });
});
