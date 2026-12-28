import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { createTestDatabase } from "../test/database.js";
import { messageFixture, userMessageFixture } from "../test/zcaFixtures.js";
import { FakeZaloClient } from "../zalo/client.js";
import { ZaloRateLimit } from "../zalo/rateLimit.js";
import { ThreadType, type Message } from "../zalo/zcaTypes.js";
import { MissedMessages, type MissedItem } from "./missed.js";
import { MessageStore } from "./store.js";
import { ListenerSupervisor } from "./supervisor.js";

const NOW = Date.parse("2026-12-29T03:00:00Z");
const MINUTE = 60_000;
const at = (minutesAgo: number) => String(NOW - minutesAgo * MINUTE);
const group = (msgId: string, minutesAgo: number, content: unknown = "tin thử") => messageFixture({ msgId, ts: at(minutesAgo), content: content as string }, "g1");
const user = (msgId: string, minutesAgo: number) => userMessageFixture({ msgId, ts: at(minutesAgo) }, "u1");
const undoOf = (msgId: string, target: string, minutesAgo: number) => group(msgId, minutesAgo, { deleteMsg: 1, globalMsgId: target });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(options: { last?: Date | null; known?: string[] } = {}) {
  vi.useFakeTimers({ now: NOW });
  const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const client = new FakeZaloClient();
  const known = new Set(options.known ?? []);
  const recalled = new Set<string>();
  const saved: string[] = [];
  const state = { last: options.last === undefined ? new Date(NOW - 10 * MINUTE) : options.last };
  const store = {
    lastMessageAt: vi.fn(async () => state.last),
    unknownMessages: vi.fn(async (ids: readonly string[]) => new Set(ids.filter((id) => !known.has(id)))),
    awaitsUndo: vi.fn(async (id: string) => known.has(id) && !recalled.has(id)),
  };
  const save = vi.fn(async (item: MissedItem) => {
    if (item.event === "message") { known.add(item.data.data.msgId); saved.push(item.data.data.msgId); }
    else { recalled.add(String(item.data.data.content.globalMsgId)); saved.push(`undo:${item.data.data.content.globalMsgId}`); }
  });
  const missed = new MissedMessages(client, store, save);
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const answer = async (type: ThreadType, messages: Message[]) => { missed.received(messages, type); await tick(); };
  return { client, store, save, saved, missed, info, warn, state, tick, answer };
}

describe("MissedMessages", () => {
  it("asks once per chat type and saves only what is missing, oldest first", async () => {
    const context = setup({ known: ["g-known"] });
    await context.missed.mark();
    void context.missed.run();
    await context.tick();
    expect(context.client.oldRequests).toEqual([{ kind: "user", before: null }]);
    await context.answer(ThreadType.User, [user("u-new", 5), user("u-old", 60)]);
    expect(context.client.oldRequests.at(-1)).toEqual({ kind: "group", before: null });
    await context.answer(ThreadType.Group, [group("g-2", 3), group("g-1", 4), group("g-known", 6), group("g-old", 90)]);
    expect(context.saved).toEqual(["u-new", "g-1", "g-2"]);
    expect(context.info).toHaveBeenCalledWith("missed messages checked", expect.objectContaining({ type: "group", received: 4, recovered: 2, reached: true }));
    // Xong rồi: khoá giải mã đổi giữa chừng thì không hỏi lại.
    await context.missed.run();
    expect(context.client.oldRequests).toHaveLength(2);
  });

  it("asks for nothing on a new install", async () => {
    const context = setup({ last: null });
    await context.missed.mark();
    await context.missed.run();
    expect(context.client.oldRequests).toEqual([]);
  });

  it("pages back until it reaches the last saved message, and stops when a page brings nothing new", async () => {
    const context = setup({ last: new Date(NOW - 30 * MINUTE) });
    await context.missed.mark();
    void context.missed.run();
    await context.tick();
    await context.answer(ThreadType.User, []);
    await context.answer(ThreadType.Group, [group("g-5", 5), group("g-4", 10)]);
    expect(context.client.oldRequests).toHaveLength(2);
    await context.tick(1_000);
    expect(context.client.oldRequests.at(-1)).toEqual({ kind: "group", before: "g-4" });
    await context.answer(ThreadType.Group, [group("g-4", 10), group("g-3", 20)]);
    await context.tick(1_000);
    expect(context.client.oldRequests.at(-1)).toEqual({ kind: "group", before: "g-3" });
    await context.answer(ThreadType.Group, [group("g-3", 20)]);
    await context.tick(60_000);
    expect(context.client.oldRequests).toHaveLength(4);
    expect(context.saved).toEqual(["g-4", "g-5", "g-3"]);
  });

  it("gives up after ten pages and says so", async () => {
    const context = setup({ last: new Date(NOW - 600 * MINUTE) });
    await context.missed.mark();
    void context.missed.run();
    await context.tick();
    await context.answer(ThreadType.User, []);
    for (let page = 1; page <= 12; page += 1) {
      await context.answer(ThreadType.Group, [group(`g-${page}`, page)]);
      await context.tick(1_000);
    }
    expect(context.client.oldRequests.filter(({ kind }) => kind === "group")).toHaveLength(10);
    expect(context.warn).toHaveBeenCalledWith("missed messages checked", expect.objectContaining({ pages: 10, reached: false }));
  });

  it("keeps the old mark when Zalo does not answer, even though newer messages were saved since", async () => {
    const context = setup();
    await context.missed.mark();
    const run = context.missed.run();
    await context.tick(15_000);
    await context.tick(15_000);
    await run;
    expect(context.warn).toHaveBeenCalledWith("Zalo did not answer the missed message request", expect.objectContaining({ type: "user" }));
    expect(context.saved).toEqual([]);

    context.state.last = new Date(NOW);
    await context.missed.mark();
    void context.missed.run();
    await context.tick();
    await context.answer(ThreadType.User, [user("u-gap", 9), user("u-old", 60)]);
    expect(context.saved).toEqual(["u-gap"]);
  });

  it("never goes back more than seven days", async () => {
    const context = setup({ last: new Date(NOW - 30 * 1440 * MINUTE) });
    await context.missed.mark();
    void context.missed.run();
    await context.tick();
    await context.answer(ThreadType.User, [user("u-6d", 6 * 1440), user("u-8d", 8 * 1440)]);
    expect(context.saved).toEqual(["u-6d"]);
  });

  it("drops the run of the previous connection, and ignores answers nobody waits for", async () => {
    const context = setup();
    context.missed.received([user("u-stray", 1)], ThreadType.User);
    await context.missed.mark();
    const first = context.missed.run();
    await context.tick();
    await context.missed.mark();
    await first;
    void context.missed.run();
    await context.tick();
    // Trả lời của loại khác không được tính là trả lời của lượt đang chờ.
    await context.answer(ThreadType.Group, [group("g-early", 1)]);
    expect(context.saved).toEqual([]);
    await context.answer(ThreadType.User, [user("u-1", 1), user("u-old", 60)]);
    expect(context.saved).toEqual(["u-1"]);
  });

  it("marks a recalled message once, and does not store the recall as a message", async () => {
    const context = setup({ known: ["g-known"] });
    for (let round = 0; round < 2; round += 1) {
      await context.missed.mark();
      void context.missed.run();
      await context.tick();
      await context.answer(ThreadType.User, []);
      await context.answer(ThreadType.Group, [undoOf("x1", "g-known", 2), undoOf("x2", "g-never-seen", 2), undoOf("x3", "g-new", 1), group("g-new", 3), group("g-old", 60)]);
    }
    expect(context.saved).toEqual(["g-new", "undo:g-known", "undo:g-new"]);
  });

  it("survives a failing database, a failing request and malformed answers", async () => {
    const context = setup();
    context.store.lastMessageAt.mockRejectedValueOnce(Object.assign(new Error("secret text"), { code: "ECONNRESET" }));
    await context.missed.mark();
    await context.missed.run();
    expect(context.client.oldRequests).toEqual([]);

    await context.missed.mark();
    context.store.unknownMessages.mockRejectedValueOnce(Object.assign(new Error("secret text"), { code: "ECONNRESET" }));
    const run = context.missed.run();
    await context.tick();
    await context.answer(ThreadType.User, [user("u-1", 1), user("u-old", 60)]);
    missingFields(context);
    await context.tick();
    await run;
    expect(JSON.stringify(context.warn.mock.calls)).not.toContain("secret text");
    expect(context.saved).toEqual([]);

    vi.spyOn(context.client, "requestOldMessages").mockImplementation(() => { throw new Error("no socket"); });
    await context.missed.mark();
    await context.missed.run();
    expect(context.saved).toEqual([]);
  });

  const missingFields = (context: ReturnType<typeof setup>) =>
    context.missed.received([{ type: 1, threadId: "g1" }, group("", 1), { ...group("g-bad", 1), data: { msgId: "g-bad", ts: "abc" } }], ThreadType.Group);
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
describe.skipIf(!testDatabaseUrl)("recovering missed messages into the database", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  const ago = (minutes: number) => String(Date.now() - minutes * MINUTE);
  const real = (msgId: string, minutes: number, content: unknown = "tin thử") => messageFixture({ msgId, ts: ago(minutes), content: content as string }, "g1");

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "missed_messages");
    await database.pool.query("INSERT INTO accounts (id,zalo_uid) OVERRIDING SYSTEM VALUE VALUES (1,'me')");
  });
  beforeEach(async () => { await database.pool.query("TRUNCATE threads, messages, events CASCADE"); });
  afterAll(async () => { await database?.drop(); });

  it("fills the gap after a restart, tells webhooks once per message, and records a recall once", async () => {
    const client = new FakeZaloClient();
    const published = vi.fn();
    const store = new MessageStore(database.pool, 1, new ZaloRateLimit(client), undefined, published);
    expect(await store.lastMessageAt()).toBeNull();
    await store.saveMessage(real("m1", 10));
    expect((await store.lastMessageAt())?.getTime()).toBeLessThan(Date.now() - 9 * MINUTE);
    published.mockClear();

    const missedPage = () => [real("m3", 1), real("x1", 2, { deleteMsg: 1, globalMsgId: "m1" }), real("m2", 3), real("m1", 10), real("m0", 60)];
    for (let round = 0; round < 2; round += 1) {
      const supervisor = new ListenerSupervisor(client, store, database.pool, 1, { alert: vi.fn(async () => undefined) });
      const before = client.oldRequests.length;
      await supervisor.start(true);
      client.emit("cipher_key", "key");
      await vi.waitFor(() => { expect(client.oldRequests).toHaveLength(before + 1); });
      client.emit("old_messages", [], ThreadType.User);
      await vi.waitFor(() => { expect(client.oldRequests).toHaveLength(before + 2); });
      client.emit("old_messages", missedPage(), ThreadType.Group);
      await vi.waitFor(async () => {
        expect((await database.pool.query("SELECT msg_id FROM messages ORDER BY ts")).rows.map((row) => row.msg_id)).toEqual(["m1", "m2", "m3"]);
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      client.handlers.clear();
      await supervisor.stop();
    }
    expect(published.mock.calls.flat()).toEqual(["m2", "m3"]);
    expect((await database.pool.query("SELECT count(*)::int AS n FROM events WHERE type='undo'")).rows[0].n).toBe(1);
    expect((await database.pool.query("SELECT recalled_at IS NOT NULL AS gone FROM messages WHERE msg_id='m1'")).rows[0].gone).toBe(true);
  });

  it("does not let a message dated in the future hide the gap", async () => {
    const store = new MessageStore(database.pool, 1, new ZaloRateLimit(new FakeZaloClient()));
    await store.saveMessage(real("future", -600));
    expect((await store.lastMessageAt())!.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  });
});
