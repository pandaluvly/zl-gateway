import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { createTestDatabase } from "../test/database.js";
import { messageFixture, userMessageFixture } from "../test/zcaFixtures.js";
import { FakeZaloClient } from "../zalo/client.js";
import { ZaloRateLimit } from "../zalo/rateLimit.js";
import { ThreadType } from "../zalo/zcaTypes.js";
import { MissedMessages, type MissedItem } from "./missed.js";
import { MessageStore } from "./store.js";
import { ListenerSupervisor } from "./supervisor.js";

const NOW = Date.parse("2026-12-29T03:00:00Z");
const MINUTE = 60_000;
const at = (minutesAgo: number) => String(NOW - minutesAgo * MINUTE);
const group = (msgId: string, minutesAgo: number, content: unknown = "tin thử") => messageFixture({ msgId, ts: at(minutesAgo), content: content as string }, "g1");
const user = (msgId: string, minutesAgo: number) => userMessageFixture({ msgId, ts: at(minutesAgo) }, "u1");
/** Tin đã nghe được sau khi nối lại: gặp nó là đã đọc tới hiện tại. */
const userNow = () => user("u-now", -300);
const groupNow = () => group("g-now", -300);
const undoOf = (msgId: string, target: string, minutesAgo: number) => group(msgId, minutesAgo, { deleteMsg: 1, globalMsgId: target });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(options: { last?: number | null; known?: string[] } = {}) {
  vi.useFakeTimers({ now: NOW });
  const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const client = new FakeZaloClient();
  const known = new Set(["u-now", "g-now", ...options.known ?? []]);
  const recalled = new Set<string>();
  const saved: string[] = [];
  const state = { mark: null as Date | null, last: options.last === undefined ? 10 : options.last };
  const store = {
    markMissed: vi.fn(async (lostAt: Date | null) => {
      if (state.last === null) return null;
      const times = [NOW - state.last * MINUTE, state.mark?.getTime(), lostAt?.getTime()].filter((value) => value !== undefined);
      return state.mark = new Date(Math.min(...times));
    }),
    clearMissed: vi.fn(async () => { state.mark = null; }),
    lastKnown: vi.fn(async (kind: string, since: Date, cutoff: Date): Promise<{ msgId: string; at: Date; nextAt: Date | null } | null> =>
      ({ msgId: `${kind}-last`, at: new Date(cutoff.getTime() - 1), nextAt: since })),
    unknownMessages: vi.fn(async (ids: readonly string[]) => new Set(ids.filter((id) => !known.has(id)))),
    awaitsUndo: vi.fn(async (id: string) => known.has(id) && !recalled.has(id)),
  };
  const save = vi.fn(async (item: MissedItem) => {
    if (item.event === "message") { known.add(item.data.data.msgId); saved.push(item.data.data.msgId); }
    else { recalled.add(String(item.data.data.content.globalMsgId)); saved.push(`undo:${item.data.data.content.globalMsgId}`); }
  });
  const make = () => new MissedMessages(client, store, save);
  const missed = make();
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  const answer = async (type: ThreadType, messages: unknown, to = missed) => { to.received(messages, type); await tick(); };
  const begin = async (to = missed) => { await to.mark(); void to.run(); await tick(); };
  const ends = () => [...info.mock.calls, ...warn.mock.calls].filter(([msg]) => msg === "missed messages checked").map(([, data]) => `${String(data?.type)}:${String(data?.end)}`);
  return { client, store, save, saved, missed, make, info, warn, state, tick, answer, begin, ends };
}
const USER = ThreadType.User;
const GROUP = ThreadType.Group;

describe("MissedMessages", () => {
  it("asks each chat type for what follows its last known message, and saves only what is missing, oldest first", async () => {
    const context = setup({ known: ["g-known"] });
    await context.begin();
    expect(context.client.oldRequests).toEqual([{ kind: "user", after: "user-last" }]);
    // Khoá giải mã gửi lại giữa lượt: không chạy chồng.
    await context.missed.run();
    await context.answer(USER, [user("u-0", 10), user("u-new", 5), userNow()]);
    expect(context.client.oldRequests).toEqual([{ kind: "user", after: "user-last" }, { kind: "group", after: "group-last" }]);
    await context.answer(GROUP, [group("g-old", 90), group("g-known", 10), group("g-2", 3), group("g-1", 4), groupNow()]);
    expect(context.saved).toEqual(["u-0", "u-new", "g-1", "g-2"]);
    expect(context.ends()).toEqual(["user:reached", "group:reached"]);
    expect(context.state.mark).toBeNull();
    await context.missed.run();
    await context.tick(3_600_000);
    expect(context.client.oldRequests).toHaveLength(2);
  });

  it("skips a chat type that never had a message", async () => {
    const context = setup();
    context.store.lastKnown.mockResolvedValue(null);
    await context.begin();
    expect(context.client.oldRequests).toEqual([]);
    expect(context.state.mark).toBeNull();
  });

  it("asks for nothing on a new install", async () => {
    const context = setup({ last: null });
    await context.begin();
    expect(context.client.oldRequests).toEqual([]);
  });

  it("reads forward page by page before saving, so a restart half way loses nothing and a recall finds its message", async () => {
    const context = setup({ last: 30 });
    await context.begin();
    await context.answer(USER, [userNow()]);
    const first = () => [group("g-3", 30), undoOf("x1", "g-4", 5), group("g-5", 20)];
    await context.answer(GROUP, first());
    expect(context.saved).toEqual([]);
    await context.tick(1_000);
    expect(context.client.oldRequests.at(-1)).toEqual({ kind: "group", after: "x1" });

    // Tiến trình mới: tin mới đã lưu, nhưng mốc trong database vẫn là mốc cũ.
    context.missed.stop();
    context.state.last = 0;
    const next = context.make();
    await context.begin(next);
    await context.answer(USER, [userNow()], next);
    await context.answer(GROUP, first(), next);
    await context.tick(1_000);
    await context.answer(GROUP, [group("g-4", 4.5), group("g-6", 4)], next);
    await context.tick(1_000);
    await context.answer(GROUP, [], next);
    expect(context.saved).toEqual(["g-3", "g-5", "g-4", "g-6"]);
    expect(context.ends()).toContain("group:reached");
    expect(context.state.mark).toBeNull();
  });

  it("applies a recall after its message even when they come in different pages", async () => {
    const context = setup({ last: 30 });
    await context.begin();
    await context.answer(USER, [userNow()]);
    await context.answer(GROUP, [group("g-0", 30), undoOf("x1", "g-1", 3), group("g-2", 5)]);
    await context.tick(1_000);
    await context.answer(GROUP, [group("g-1", 6), groupNow()]);
    expect(context.saved).toEqual(["g-0", "g-1", "g-2", "undo:g-1"]);
  });

  it("stops after a hundred pages and keeps what it got", async () => {
    const context = setup({ last: 600 });
    await context.begin();
    await context.answer(USER, [userNow()]);
    for (let page = 0; page < 102; page += 1) {
      await context.answer(GROUP, [group(`g-${page}`, 600 - page)]);
      await context.tick(1_000);
    }
    expect(context.ends()).toEqual(["user:gap", "group:page_limit"]);
    expect(context.saved).toHaveLength(100);
    expect(context.state.mark).toBeNull();
  });

  it("warns when Zalo skipped the known message that follows the last one", async () => {
    const context = setup();
    await context.begin();
    await context.answer(USER, [user("u-late", 2), userNow()]);
    await context.answer(GROUP, [group("g-next", 10), groupNow()]);
    expect(context.ends()).toEqual(["group:reached", "user:gap"]);
    expect(context.saved).toEqual(["u-late", "g-next"]);
    expect(context.state.mark).toBeNull();
  });

  it("keeps the mark when Zalo sends only older messages, or the answer is malformed", async () => {
    for (const reply of [null, {}, [{ type: 0, threadId: "u1" }, user("", 1), { ...user("u-bad", 1), data: { msgId: "u-bad", ts: "abc" } }]]) {
      const context = setup();
      await context.begin();
      await context.answer(USER, reply);
      // Đúng như lần chạy thật 29/12: trang tin từ hôm trước.
      await context.answer(GROUP, [group("g-y1", 1440), group("g-y2", 1430)]);
      expect(context.ends()).toEqual(["user:no_answer", "group:wrong_order"]);
      expect(context.saved).toEqual([]);
      expect(context.state.mark).toEqual(new Date(NOW - 10 * MINUTE));
      context.missed.stop();
      vi.restoreAllMocks();
    }
  });

  it("accepts an empty answer when nothing known follows, otherwise asks three more times and lets go", async () => {
    for (const reply of [[], [user("user-last", 12)]]) {
      const context = setup();
      context.store.lastKnown.mockImplementation(async (kind, since) => ({ msgId: `${kind}-last`, at: since, nextAt: kind === "user" ? since : null }));
      await context.begin();
      for (const wait of [60_000, 300_000, 900_000, 0]) {
        await context.answer(USER, reply);
        // Nhóm đã xong từ lượt đầu: các lượt sau không hỏi lại.
        await context.answer(GROUP, []);
        if (wait > 0) expect(context.state.mark).not.toBeNull();
        await context.tick(wait);
      }
      expect(context.client.oldRequests.map((request) => request.kind)).toEqual(["user", "group", "user", "user", "user"]);
      expect(context.ends()).toEqual(["user:empty", "group:empty", "user:empty", "user:empty", "user:empty"]);
      expect(context.state.mark).toBeNull();
      vi.restoreAllMocks();
    }
  });

  it("does not count an unanswered request as an empty answer", async () => {
    const context = setup();
    await context.begin();
    await context.answer(USER, null);
    await context.answer(GROUP, [group("g-1", 10), groupNow()]);
    for (const wait of [60_000, 300_000, 900_000]) {
      await context.tick(wait);
      await context.answer(USER, []);
    }
    expect(context.ends()).toEqual(["group:reached", "user:no_answer", "user:empty", "user:empty", "user:empty"]);
    // Mới rỗng ba lần: vẫn giữ mốc cho lần nối sau.
    expect(context.state.mark).not.toBeNull();
    context.missed.stop();
  });

  it("reads past messages sent in the same millisecond", async () => {
    const context = setup();
    await context.begin();
    await context.answer(USER, [user("u-1", 10), userNow()]);
    await context.answer(GROUP, [group("g-1", 10), group("g-2", 5)]);
    await context.tick(1_000);
    await context.answer(GROUP, [group("g-3", 5)]);
    await context.tick(1_000);
    expect(context.client.oldRequests.at(-1)).toEqual({ kind: "group", after: "g-3" });
    await context.answer(GROUP, []);
    expect(context.saved).toEqual(["u-1", "g-1", "g-2", "g-3"]);
    expect(context.ends()).toEqual(["user:reached", "group:reached"]);
  });

  it("does not call it done when Zalo sends the same page again", async () => {
    const context = setup();
    await context.begin();
    await context.answer(USER, [user("u-1", 10), userNow()]);
    const page = [group("g-1", 10), group("g-2", 5)];
    await context.answer(GROUP, page);
    await context.tick(1_000);
    await context.answer(GROUP, page);
    expect(context.ends()).toEqual(["user:reached", "group:repeated"]);
    expect(context.saved).toEqual(["u-1", "g-1", "g-2"]);
    expect(context.state.mark).not.toBeNull();
    context.missed.stop();
  });

  it("keeps the moment it started when the database refuses the mark on a fresh start", async () => {
    const context = setup();
    context.store.markMissed.mockRejectedValueOnce(Object.assign(new Error("down"), { code: "ECONNRESET" }));
    await context.begin();
    expect(context.store.markMissed).toHaveBeenLastCalledWith(new Date(NOW));
    context.missed.stop();
  });

  it("writes the mark before recovering when it could not be written earlier", async () => {
    const context = setup();
    context.missed.lost();
    context.store.markMissed.mockRejectedValueOnce(Object.assign(new Error("down"), { code: "ECONNRESET" }));
    await context.begin();
    expect(context.store.markMissed).toHaveBeenCalledTimes(2);
    expect(context.store.markMissed).toHaveBeenLastCalledWith(new Date(NOW));
    expect(context.state.mark).toEqual(new Date(NOW - 10 * MINUTE));
    expect(context.client.oldRequests).toHaveLength(1);
    context.missed.stop();
  });

  it("tries again three times on the same connection when Zalo does not answer, then waits for the next one", async () => {
    const context = setup();
    await context.begin();
    await context.tick(3_600_000);
    expect(context.client.oldRequests).toHaveLength(8);
    expect(context.state.mark).not.toBeNull();

    context.state.last = 0;
    await context.begin();
    await context.answer(USER, [user("u-gap", 9), userNow()]);
    await context.answer(GROUP, [groupNow()]);
    expect(context.saved).toEqual(["u-gap"]);
    expect(context.state.mark).toBeNull();
  });

  it("does not call it done when saving fails", async () => {
    const context = setup();
    context.save.mockRejectedValueOnce(Object.assign(new Error("secret text"), { code: "ECONNRESET" }));
    await context.begin();
    await context.answer(USER, [user("u-1", 1), userNow()]);
    // Chat riêng hỏng thì nhóm vẫn được lấy.
    await context.answer(GROUP, [group("g-1", 2), groupNow()]);
    expect(context.saved).toEqual(["g-1"]);
    expect(context.store.clearMissed).not.toHaveBeenCalled();
    await context.tick(60_000);
    await context.answer(USER, [user("u-1", 1), userNow()]);
    await context.answer(GROUP, [group("g-1", 2), groupNow()]);
    expect(context.saved).toEqual(["g-1", "u-1"]);
    expect(context.state.mark).toBeNull();
    expect(JSON.stringify(context.warn.mock.calls)).not.toContain("secret text");
  });

  it("starts from the moment the connection was lost when the database cannot be asked", async () => {
    const context = setup();
    context.missed.lost();
    await context.tick(5 * MINUTE);
    context.store.markMissed.mockRejectedValue(Object.assign(new Error("down"), { code: "ECONNRESET" }));
    await context.begin();
    context.missed.stop();
    expect(context.client.oldRequests).toEqual([]);
    context.store.markMissed.mockReset();
    context.store.markMissed.mockImplementation(async (lostAt) => context.state.mark = lostAt);
    // Database hồi, đệm đã xả nên tin cuối đã là "bây giờ".
    context.state.last = -5;
    await context.begin();
    expect(context.store.markMissed).toHaveBeenLastCalledWith(new Date(NOW));
    expect(context.state.mark).toEqual(new Date(NOW));
  });

  it("never goes back more than seven days, and says what it leaves out", async () => {
    const context = setup({ last: 30 * 1440 });
    await context.begin();
    await context.answer(USER, [user("u-8d", 8 * 1440), user("u-6d", 6 * 1440), userNow()]);
    expect(context.saved).toEqual(["u-6d"]);
    expect(context.warn).toHaveBeenCalledWith("missed messages older than seven days are not recovered", expect.anything());
  });

  it("drops the run of the previous connection, and ignores answers nobody waits for", async () => {
    const context = setup();
    context.missed.received([user("u-stray", 1)], USER);
    await context.begin();
    context.missed.lost();
    await context.answer(USER, [user("u-late", 1), userNow()]);
    expect(context.saved).toEqual([]);
    await context.begin();
    await context.answer(GROUP, [group("g-early", 1)]);
    expect(context.saved).toEqual([]);
    await context.answer(USER, [user("u-1", 1), userNow()]);
    expect(context.saved).toEqual(["u-1"]);
  });

  it("marks a recalled message once, and does not store the recall as a message", async () => {
    const context = setup({ known: ["g-known"] });
    for (let round = 0; round < 2; round += 1) {
      await context.begin();
      await context.answer(USER, [userNow()]);
      await context.answer(GROUP, [undoOf("x1", "g-known", 2), undoOf("x2", "g-never-seen", 2), undoOf("x3", "g-new", 1), group("g-new", 3), groupNow()]);
    }
    expect(context.saved).toEqual(["g-new", "undo:g-known", "undo:g-new"]);
  });

  it("survives a socket that is already gone", async () => {
    const context = setup();
    vi.spyOn(context.client, "requestOldMessages").mockImplementation(() => { throw new Error("no socket"); });
    await context.begin();
    expect(context.ends()).toEqual(["user:no_answer", "group:no_answer"]);
    context.missed.stop();
  });
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
describe.skipIf(!testDatabaseUrl)("recovering missed messages into the database", () => {
  // Máy bận thì database trả lời chậm hơn mức chờ mặc định 1 giây.
  const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, 10_000);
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
    expect(await store.markMissed(new Date())).toBeNull();
    await store.saveMessage(real("m1", 10));
    published.mockClear();

    const missedPage = () => [real("m1", 10), real("m2", 5), real("x1", 2, { deleteMsg: 1, globalMsgId: "m1" }), real("m3", 1)];
    for (let round = 0; round < 2; round += 1) {
      const supervisor = new ListenerSupervisor(client, store, database.pool, 1, { alert: vi.fn(async () => undefined) });
      const before = client.oldRequests.length;
      await supervisor.start(true);
      client.emit("cipher_key", "key");
      await waitFor(() => { expect(client.oldRequests).toHaveLength(before + 1); });
      // Chưa từng có chat riêng: chỉ hỏi nhóm. Lần hai đã có m2, m3 nên hỏi từ m2.
      expect(client.oldRequests.at(-1)).toEqual({ kind: "group", after: round === 0 ? "m1" : "m2" });
      client.emit("old_messages", missedPage(), ThreadType.Group);
      await waitFor(() => { expect(client.oldRequests).toHaveLength(before + 2); });
      expect(client.oldRequests.at(-1)).toEqual({ kind: "group", after: "m3" });
      client.emit("old_messages", [], ThreadType.Group);
      await waitFor(async () => {
        expect((await database.pool.query("SELECT msg_id FROM messages ORDER BY ts")).rows.map((row) => row.msg_id)).toEqual(["m1", "m2", "m3"]);
      });
      await waitFor(async () => { expect((await database.pool.query("SELECT missed_since FROM accounts")).rows).toEqual([{ missed_since: null }]); });
      client.handlers.clear();
      await supervisor.stop();
    }
    expect(published.mock.calls.flat()).toEqual(["m2", "m3"]);
    expect((await database.pool.query("SELECT count(*)::int AS n FROM events WHERE type='undo'")).rows[0].n).toBe(1);
    expect((await database.pool.query("SELECT recalled_at IS NOT NULL AS gone FROM messages WHERE msg_id='m1'")).rows[0].gone).toBe(true);
  });

  it("keeps the earliest mark until it is cleared, and ignores a message dated in the future", async () => {
    const store = new MessageStore(database.pool, 1, new ZaloRateLimit(new FakeZaloClient()));
    await store.saveMessage(real("m1", 10));
    await store.saveMessage(messageFixture({ msgId: "future", ts: ago(-600) }, "g2"));
    const first = await store.markMissed(null);
    expect(first!.getTime()).toBeLessThan(Date.now() - 9 * MINUTE);
    await store.saveMessage(real("m2", 0));
    expect(await store.markMissed(new Date())).toEqual(first);
    const lost = new Date(Date.now() - 20 * MINUTE);
    expect(await store.markMissed(lost)).toEqual(lost);
    await store.clearMissed();
    expect((await store.markMissed(null))!.getTime()).toBeGreaterThan(first!.getTime());
  });

  it("asks from the last message of each chat type, one further back when nothing known follows it", async () => {
    const store = new MessageStore(database.pool, 1, new ZaloRateLimit(new FakeZaloClient()));
    const minutes = (value: number) => new Date(Date.now() - value * MINUTE);
    const ask = async (kind: "user" | "group", since: number) => {
      const found = await store.lastKnown(kind, minutes(since), minutes(since + 2));
      return found && [found.msgId, found.nextAt === null ? null : Math.round((Date.now() - found.nextAt.getTime()) / MINUTE)];
    };
    expect(await ask("group", 0)).toBeNull();
    await store.saveMessage(real("m1", 30));
    expect(await ask("group", 0)).toEqual(["m1", null]);
    // Tin duy nhất nằm sát mốc vẫn dùng làm mốc hỏi được.
    expect(await ask("group", 29)).toEqual(["m1", null]);
    await store.saveMessage(real("m2", 20));
    await store.saveMessage(userMessageFixture({ msgId: "u1", ts: ago(15) }, "u1"));
    expect(await ask("group", 10)).toEqual(["m1", 20]);
    await store.saveMessage(real("m3", 11));
    // m4 tới sau mốc: đã nghe sau khi nối lại, không tính.
    await store.saveMessage(real("m4", 5));
    expect(await ask("group", 10)).toEqual(["m2", 11]);
    expect(await ask("user", 10)).toEqual(["u1", null]);
  });

  it("still finds the gap when the database was down at startup and a new message is waiting to be saved", async () => {
    const client = new FakeZaloClient();
    const store = new MessageStore(database.pool, 1, new ZaloRateLimit(client));
    await store.clearMissed();
    await store.saveMessage(real("m1", 10));
    const down = Object.assign(new Error("down"), { code: "ECONNREFUSED" });
    const markMissed = vi.spyOn(store, "markMissed").mockRejectedValueOnce(down).mockRejectedValueOnce(down);
    const saveMessage = vi.spyOn(store, "saveMessage");
    const supervisor = new ListenerSupervisor(client, store, database.pool, 1, { alert: vi.fn(async () => undefined) });
    await supervisor.start(true);
    // Mốc chưa ghi được: tin mới phải chờ trong đệm.
    client.emit("message", real("m-new", 0));
    await waitFor(() => { expect(markMissed).toHaveBeenCalledTimes(2); });
    await waitFor(() => { expect(supervisor.status).toBe("db_down"); });
    expect(saveMessage).not.toHaveBeenCalled();
    // Database hồi: tin kế tiếp kéo theo việc ghi mốc, rồi mới lưu và xả đệm.
    client.emit("message", real("m-new2", 0));
    await waitFor(async () => {
      expect((await database.pool.query("SELECT count(*)::int AS n FROM messages")).rows[0].n).toBe(3);
    });
    const since = (await database.pool.query("SELECT missed_since FROM accounts")).rows[0].missed_since as Date;
    expect(since.getTime()).toBeLessThan(Date.now() - 9 * MINUTE);
    client.emit("cipher_key", "key");
    await waitFor(() => { expect(client.oldRequests).toEqual([{ kind: "group", after: "m1" }]); });
    await supervisor.stop();
  });

  it("keeps the mark, instead of buffering, when the database refuses a recovered message", async () => {
    const client = new FakeZaloClient();
    const store = new MessageStore(database.pool, 1, new ZaloRateLimit(client));
    await store.clearMissed();
    await store.saveMessage(real("m1", 10));
    const supervisor = new ListenerSupervisor(client, store, database.pool, 1, { alert: vi.fn(async () => undefined) });
    await supervisor.start(true);
    vi.spyOn(store, "saveMessage").mockRejectedValue(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    client.emit("cipher_key", "key");
    await waitFor(() => { expect(client.oldRequests).toHaveLength(1); });
    client.emit("old_messages", [real("m2", 1), real("m-now", -1)], ThreadType.Group);
    await waitFor(() => { expect(store.saveMessage).toHaveBeenCalledTimes(1); });
    await supervisor.stop();
    expect(store.saveMessage).toHaveBeenCalledTimes(1);
    expect((await database.pool.query("SELECT missed_since IS NOT NULL AS kept FROM accounts")).rows).toEqual([{ kept: true }]);
  });
});
