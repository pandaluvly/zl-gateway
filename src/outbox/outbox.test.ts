import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase } from "../test/database.js";
import { FakeZaloClient } from "../zalo/client.js";
import {
  OutboxDisabledError, OutboxEmptyError, OutboxFileLimitError, OutboxNoRecentIncomingError, OutboxRateLimitError, OutboxSendFailedError,
  OutboxService, OutboxStateError, OutboxUnavailableError, readActiveAutoReplyRules, sendErrorCode, sendTimeoutMs, type NewOutboxFile,
} from "./index.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

afterEach(() => { vi.unstubAllEnvs(); });

describe("outbox send while SEND_MODE is not approve", () => {
  it.each([undefined, "off", "OFF", "", "auto", "approve "])("refuses with SEND_MODE=%s and touches neither Zalo nor the database", async (mode) => {
    const client = new FakeZaloClient();
    const getClient = vi.fn(() => client);
    const query = vi.fn();
    const connect = vi.fn();
    const service = new OutboxService({ query, connect } as unknown as Pool, getClient, { SEND_MODE: mode });

    await expect(service.send("1", "minh")).rejects.toBeInstanceOf(OutboxDisabledError);

    expect(client.sent).toEqual([]);
    expect(client.calls).toEqual([]);
    expect(getClient).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("reads SEND_MODE from process.env when called, not when constructed", async () => {
    const service = new OutboxService({ query: vi.fn(), connect: vi.fn() } as unknown as Pool, () => null);
    vi.stubEnv("SEND_MODE", "auto");
    await expect(service.send("1", "minh")).rejects.toBeInstanceOf(OutboxDisabledError);
    vi.stubEnv("SEND_MODE", "approve");
    // Giờ đã qua cổng SEND_MODE và đi tới DB (pool giả không có connect thật).
    await expect(service.send("1", "minh")).rejects.not.toBeInstanceOf(OutboxDisabledError);
  });
});

describe("sendErrorCode", () => {
  it.each([
    [Object.assign(new Error("Tin nhắn chứa nội dung riêng"), { code: 114 }), "zalo_114"],
    [Object.assign(new Error("x"), { code: "-1" }), "zalo_-1"],
    [new Error("fetch failed"), "network"],
    [new Error("zalo_send_timeout"), "timeout_unknown"],
    [new Error("Nội dung tin: chào anh"), "send_failed"],
    [Object.assign(new Error("x"), { code: "chữ dài bất kỳ" }), "send_failed"],
    ["string", "send_failed"],
  ])("maps %s to a short code without the message", (error, code) => {
    expect(sendErrorCode(error)).toBe(code);
  });
});

describe.skipIf(!testDatabaseUrl)("outbox records", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: FakeZaloClient;
  let ready: boolean;
  const environment = { SEND_MODE: "approve" };
  let service: OutboxService;

  const stored = async (id: string) => (await database.pool.query<Record<string, unknown>>("SELECT * FROM outbox WHERE id=$1", [id])).rows[0];
  const incoming = (thread: string, sender: string, age = "1 day") => database.pool.query(
    `INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES (gen_random_uuid()::text,$1,$2,now() - $3::interval,'x','{}')`,
    [thread, sender, age],
  );

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "outbox_service");
    await database.pool.query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    await database.pool.query("INSERT INTO threads (id,account_id,type) VALUES ('g1',1,'group'),('u1',1,'user'),('quiet',1,'user')");
  });

  beforeEach(async () => {
    await database.pool.query("TRUNCATE outbox, outbox_files, api_events, messages RESTART IDENTITY"); // api_events.draft_id trỏ vào outbox
    await incoming("g1", "u-khach");
    await incoming("u1", "u1");
    client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    ready = true;
    service = new OutboxService(database.pool, () => ready ? client : null, environment);
  });

  afterAll(async () => { await database?.drop(); });

  it("writes a draft", async () => {
    const draft = await service.createDraft("g1", "Chào anh", "manual", "minh");
    expect(await stored(draft.id)).toMatchObject({
      thread_id: "g1", text: "Chào anh", source: "manual", status: "draft", created_by: "minh",
      approved_by: null, approved_at: null, sent_at: null, error: null,
    });
  });

  it("edits only a draft", async () => {
    const draft = await service.createDraft("g1", "Cũ", "llm", "bot");
    await service.updateText(draft.id, "Mới");
    expect(await stored(draft.id)).toMatchObject({ text: "Mới", status: "draft" });
    await service.reject(draft.id);
    await expect(service.updateText(draft.id, "Nữa")).rejects.toBeInstanceOf(OutboxStateError);
    expect(await stored(draft.id)).toMatchObject({ text: "Mới", status: "rejected" });
  });

  it("rejects a draft or an approved item, and a rejected item stays rejected", async () => {
    const draft = await service.createDraft("g1", "Bỏ", "auto_rule", "rule");
    const approved = await service.createDraft("g1", "Bỏ sau duyệt", "manual", "minh");
    await service.approve(approved.id, "minh");
    for (const { id } of [draft, approved]) {
      await service.reject(id);
      expect(await stored(id)).toMatchObject({ status: "rejected" });
      await expect(service.approve(id, "minh")).rejects.toBeInstanceOf(OutboxStateError);
      await expect(service.reject(id)).rejects.toBeInstanceOf(OutboxStateError);
    }
    await expect(service.reject("999999")).rejects.toBeInstanceOf(OutboxStateError);
  });

  it("sends a group draft exactly once with the group thread type and records sent", async () => {
    const draft = await service.createDraft("g1", "Dạ e gửi anh ạ", "llm", "bot");
    const sent = await service.send(draft.id, "bot-key");
    expect(client.sent).toEqual([{ text: "Dạ e gửi anh ạ", threadId: "g1", kind: "group" }]);
    expect(sent).toMatchObject({ id: draft.id, status: "sent", approved_by: "bot-key", error: null });
    const row = await stored(draft.id);
    expect(row?.sent_at).toBeInstanceOf(Date);
    expect(row?.approved_at).toBeInstanceOf(Date);
    // Lần hai: không còn là nháp, không gọi Zalo thêm.
    await expect(service.send(draft.id, "bot-key")).rejects.toBeInstanceOf(OutboxStateError);
    expect(client.sent).toHaveLength(1);
  });

  it("sends a private chat draft with the user thread type", async () => {
    const draft = await service.createDraft("u1", "Ok a", "manual", "minh");
    await service.send(draft.id, "minh");
    expect(client.sent).toEqual([{ text: "Ok a", threadId: "u1", kind: "user" }]);
  });

  it("marks failed with a short code when Zalo throws, and does not retry", async () => {
    client.sendScript = async () => { throw Object.assign(new Error("Nội dung bí mật"), { code: 114 }); };
    const draft = await service.createDraft("g1", "Hỏng", "llm", "bot");
    const error = await service.send(draft.id, "bot").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OutboxSendFailedError);
    expect((error as OutboxSendFailedError).item).toMatchObject({ status: "failed", error: "zalo_114" });
    expect(await stored(draft.id)).toMatchObject({ status: "failed", error: "zalo_114", sent_at: null });
    expect(client.sent).toHaveLength(1);
    await expect(service.send(draft.id, "bot")).rejects.toBeInstanceOf(OutboxStateError);
    expect(client.sent).toHaveLength(1);
  });

  it("refuses a thread with no message from someone else in 30 days, counting own and old messages as none", async () => {
    await incoming("quiet", "me");
    await incoming("quiet", "0");
    await incoming("quiet", "u-cu", "31 days");
    const draft = await service.createDraft("quiet", "Nhắn lạnh", "llm", "bot");
    await expect(service.send(draft.id, "bot")).rejects.toBeInstanceOf(OutboxNoRecentIncomingError);
    expect(await stored(draft.id)).toMatchObject({ status: "draft", approved_by: null });
    expect(client.sent).toEqual([]);
  });

  it("sends to a quiet group listed in SEND_QUIET_GROUPS, but keeps every other check", async () => {
    await database.pool.query("INSERT INTO threads (id,account_id,type,name) SELECT v.id, t.account_id, v.type, v.id FROM threads t, (VALUES ('9001','group'),('9002','group'),('9003','user')) v(id,type) WHERE t.id='g1'");
    const listed = { SEND_MODE: "approve", SEND_QUIET_GROUPS: "9001,9003" };
    const open = new OutboxService(database.pool, () => client, listed);
    for (const thread of ["9002", "9003"]) {
      const refused = await open.createDraft(thread, "Nhắn lạnh", "llm", "bot");
      await expect(open.send(refused.id, "bot")).rejects.toBeInstanceOf(OutboxNoRecentIncomingError);
    }
    const draft = await open.createDraft("9001", "Đơn hàng", "llm", "bot");
    await expect(service.send(draft.id, "bot")).rejects.toBeInstanceOf(OutboxNoRecentIncomingError);
    await expect(new OutboxService(database.pool, () => client, { ...listed, SEND_MODE: "off" }).send(draft.id, "bot")).rejects.toBeInstanceOf(OutboxDisabledError);
    expect(client.sent).toEqual([]);
    await open.send(draft.id, "bot");
    expect(client.sent).toEqual([{ text: "Đơn hàng", threadId: "9001", kind: "group" }]);
    const over = await open.createDraft("9001", "Đơn thứ hai", "llm", "bot");
    await expect(new OutboxService(database.pool, () => client, { ...listed, SEND_MAX_PER_DAY: "1" }).send(over.id, "bot")).rejects.toMatchObject({ window: "24h" });
  });

  it("sends to any silent chat with RECENT_INCOMING_CHECK=off, but keeps every other check", async () => {
    await database.pool.query("INSERT INTO threads (id,account_id,type,name) SELECT v.id, t.account_id, v.type, v.id FROM threads t, (VALUES ('9101','group'),('9103','user')) v(id,type) WHERE t.id='g1'");
    const off = { SEND_MODE: "approve", RECENT_INCOMING_CHECK: "off" };
    const open = new OutboxService(database.pool, () => client, off);
    for (const thread of ["9101", "9103"]) {
      const draft = await open.createDraft(thread, "Chào", "llm", "bot");
      await expect(service.send(draft.id, "bot")).rejects.toBeInstanceOf(OutboxNoRecentIncomingError);
      await expect(new OutboxService(database.pool, () => client, { ...off, SEND_MODE: "off" }).send(draft.id, "bot")).rejects.toBeInstanceOf(OutboxDisabledError);
      await open.send(draft.id, "bot");
    }
    expect(client.sent.map(({ threadId }) => threadId)).toEqual(["9101", "9103"]);
    const over = await open.createDraft("9101", "Tin nữa", "llm", "bot");
    await expect(new OutboxService(database.pool, () => client, { ...off, SEND_MAX_PER_DAY: "2" }).send(over.id, "bot")).rejects.toMatchObject({ window: "24h" });
  });

  it("answers unavailable without changing the draft when the listener is not connected", async () => {
    ready = false;
    const draft = await service.createDraft("g1", "Chờ", "llm", "bot");
    await expect(service.send(draft.id, "bot")).rejects.toBeInstanceOf(OutboxUnavailableError);
    expect(await stored(draft.id)).toMatchObject({ status: "draft" });
  });

  it("caps sends at 10 per 10 minutes and 50 per 24 hours, counting only sent (and in-flight) items", async () => {
    const seed = (count: number, age: string, status = "sent") => database.pool.query(
      `INSERT INTO outbox (thread_id,text,source,status,sent_at,approved_at)
       SELECT 'g1','x','llm',$2, CASE WHEN $2='sent' THEN now() - $3::interval END, now() - $3::interval FROM generate_series(1,$1)`,
      [count, status, age],
    );
    await seed(9, "1 minute");
    await seed(5, "1 minute", "failed");
    await seed(5, "1 minute", "rejected");
    const ninth = await service.createDraft("g1", "thứ 10", "llm", "bot");
    await service.send(ninth.id, "bot");
    const over = await service.createDraft("g1", "thứ 11", "llm", "bot");
    await expect(service.send(over.id, "bot")).rejects.toMatchObject({ window: "10m" });
    expect(await stored(over.id)).toMatchObject({ status: "draft" });

    await database.pool.query("UPDATE outbox SET sent_at = now() - interval '2 hours' WHERE status='sent'");
    await seed(40, "3 hours");
    await expect(service.send(over.id, "bot")).rejects.toBeInstanceOf(OutboxRateLimitError);
    await expect(service.send(over.id, "bot")).rejects.toMatchObject({ window: "24h" });
    await database.pool.query("UPDATE outbox SET sent_at = now() - interval '25 hours' WHERE id = (SELECT id FROM outbox WHERE status='sent' ORDER BY id LIMIT 1)");
    await service.send(over.id, "bot");
    expect(client.sent).toHaveLength(2);
  });

  it("uses SEND_MAX_PER_DAY for the 24 hour cap and keeps the 10 minute cap", async () => {
    const raised = new OutboxService(database.pool, () => client, { SEND_MODE: "approve", SEND_MAX_PER_DAY: "90" });
    const seed = (count: number, age: string) => database.pool.query(
      `INSERT INTO outbox (thread_id,text,source,status,sent_at,approved_at)
       SELECT 'g1','x','llm','sent', now() - $2::interval, now() - $2::interval FROM generate_series(1,$1)`,
      [count, age],
    );
    await seed(89, "3 hours");
    const last = await raised.createDraft("g1", "thứ 90", "llm", "bot");
    await expect(service.send(last.id, "bot")).rejects.toMatchObject({ window: "24h" });
    await raised.send(last.id, "bot");
    const over = await raised.createDraft("g1", "thứ 91", "llm", "bot");
    await expect(raised.send(over.id, "bot")).rejects.toMatchObject({ window: "24h" });

    await database.pool.query("TRUNCATE outbox, outbox_files, api_events RESTART IDENTITY");
    await seed(10, "1 minute");
    const fast = await raised.createDraft("g1", "thứ 11", "llm", "bot");
    await expect(raised.send(fast.id, "bot")).rejects.toMatchObject({ window: "10m" });
    expect(client.sent).toHaveLength(1);

    const faster = new OutboxService(database.pool, () => client, { SEND_MODE: "approve", SEND_MAX_PER_10_MIN: "30" });
    await seed(19, "1 minute");
    await faster.send(fast.id, "bot");
    const tooFast = await faster.createDraft("g1", "thứ 31", "llm", "bot");
    await expect(faster.send(tooFast.id, "bot")).rejects.toMatchObject({ window: "10m" });
    expect(client.sent).toHaveLength(2);
  });

  it("lets only one of two concurrent sends of the same draft reach Zalo", async () => {
    const draft = await service.createDraft("g1", "Một lần", "llm", "bot");
    const results = await Promise.allSettled([service.send(draft.id, "a"), service.send(draft.id, "b")]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(client.sent).toHaveLength(1);
  });

  const pdfFile: NewOutboxFile = { kind: "file", filename: "a.pdf", mediaType: "application/pdf", width: null, height: null, bytes: Buffer.from("%PDF-1.7 x") };

  it("scales the send timeout with the file size, up to 10 minutes", () => {
    expect(sendTimeoutMs(null)).toBe(30_000);
    expect(sendTimeoutMs(1)).toBe(121_000);
    expect(sendTimeoutMs(100 * 1024 * 1024)).toBe(520_000);
    expect(sendTimeoutMs(2 * 1024 * 1024 * 1024)).toBe(600_000);
  });

  // File pdf nhỏ: 120 giây + 1 giây cho phần lẻ 256 KB.
  it.each([[false, 30_000], [true, 121_000]] as const)("with files=%s waits %i ms for Zalo, then marks timeout_unknown without retrying", async (withFile, limit) => {
    const draft = await service.createDraft("g1", "Chờ", "llm", "bot");
    if (withFile) await service.addFile(draft.id, pdfFile, "bot");
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    // Zalo không bao giờ trả lời.
    client.sendScript = () => { reach(); return new Promise(() => undefined); };
    const sending = service.send(draft.id, "bot").catch((caught: unknown) => caught);
    // Chỉ giả setTimeout của lần gửi; DB vẫn chạy thật. sendMessage và setTimeout chạy cùng một nhịp nên khi `reached` xong thì hẹn giờ đã đặt.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await reached;
      vi.advanceTimersByTime(limit - 1);
      expect(await stored(draft.id)).toMatchObject({ status: "approved" });
      vi.advanceTimersByTime(1);
      const error = await sending;
      expect(error).toBeInstanceOf(OutboxSendFailedError);
      expect(await stored(draft.id)).toMatchObject({ status: "failed", error: "timeout_unknown" });
      expect(client.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to send a blank draft without files, and sends a blank draft with a file", async () => {
    const blank = await service.createDraft("g1", "", "llm", "bot");
    await expect(service.send(blank.id, "bot")).rejects.toBeInstanceOf(OutboxEmptyError);
    expect(await stored(blank.id)).toMatchObject({ status: "draft", approved_by: null });
    await service.addFile(blank.id, pdfFile, "bot");
    await service.send(blank.id, "bot");
    expect(client.sent).toEqual([{ text: "", threadId: "g1", kind: "group", attachments: [{ data: pdfFile.bytes, filename: "a.pdf", totalSize: pdfFile.bytes.length }] }]);
  });

  it("lets only one of two concurrent uploads take the last of the 5 file slots", async () => {
    const draft = await service.createDraft("g1", "Nhiều file", "llm", "bot");
    for (let index = 0; index < 4; index += 1) await service.addFile(draft.id, pdfFile, "bot");
    const results = await Promise.allSettled([service.addFile(draft.id, pdfFile, "a"), service.addFile(draft.id, pdfFile, "b")]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: expect.any(OutboxFileLimitError) });
    expect((await database.pool.query("SELECT count(*)::int AS n FROM outbox_files")).rows[0]).toEqual({ n: 5 });
  });

  it("removes a file only from a draft", async () => {
    const draft = await service.createDraft("g1", "x", "llm", "bot");
    const file = await service.addFile(draft.id, pdfFile, "bot");
    await service.reject(draft.id);
    await expect(service.removeFile(draft.id, file.id)).rejects.toBeInstanceOf(OutboxStateError);
    await expect(service.addFile(draft.id, pdfFile, "bot")).rejects.toBeInstanceOf(OutboxStateError);
  });

  it("clears file bytes 7 days after a finished (or stuck approved) draft and 30 days after a forgotten draft, keeping the metadata", async () => {
    const make = async (status: string, created: string, sent: string | null = null) => {
      const draft = await service.createDraft("g1", status, "llm", "bot");
      await service.addFile(draft.id, pdfFile, "bot");
      await database.pool.query(
        "UPDATE outbox SET status=$2, created_at=now() - $3::interval, approved_at=CASE WHEN $4::interval IS NULL THEN NULL ELSE now() - $4::interval END, sent_at=now() - $4::interval WHERE id=$1",
        [draft.id, status, created, sent],
      );
      return draft.id;
    };
    const cleared = [await make("sent", "9 days", "8 days"), await make("rejected", "8 days"), await make("failed", "8 days"), await make("draft", "31 days"), await make("approved", "40 days", "39 days")];
    const kept = [await make("sent", "6 days", "6 days"), await make("sent", "10 days", "1 day"), await make("draft", "29 days"), await make("rejected", "6 days"), await make("approved", "40 days", "1 day")];

    expect(await service.cleanupFiles()).toBe(5);
    expect(await service.cleanupFiles()).toBe(0);
    const rows = (await database.pool.query<{ outbox_id: string; data: Buffer | null; filename: string; size: number; sha256: string }>(
      "SELECT outbox_id::text, data, filename, size, sha256 FROM outbox_files",
    )).rows;
    for (const id of cleared) expect(rows.find((row) => row.outbox_id === id)).toMatchObject({ data: null, filename: "a.pdf", size: pdfFile.bytes.length });
    for (const id of kept) expect(rows.find((row) => row.outbox_id === id)?.data).toEqual(pdfFile.bytes);
  });

  it("reads only active auto-reply rules", async () => {
    await database.pool.query("INSERT INTO auto_reply_rules (thread_id,reply_template,active) VALUES ('g1','bật',true),('g1','tắt',false)");
    await database.pool.query("INSERT INTO auto_reply_rules (thread_id,reply_template) VALUES ('g1','mặc định')");
    expect((await readActiveAutoReplyRules(database.pool)).map((rule) => rule.reply_template)).toEqual(["bật"]);
  });
});
