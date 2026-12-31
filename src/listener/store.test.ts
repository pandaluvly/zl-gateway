import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDatabase } from "../test/database.js";
import { failOnQuery, withConnect } from "../test/fakePool.js";
import { allGroupsFixture, groupEventFixture, groupInfoFixture, groupInfoMissing, groupWithMembers, messageFixture, undoFixture, userMessageFixture } from "../test/zcaFixtures.js";
import { FakeZaloClient } from "../zalo/client.js";
import { ZaloRateLimit } from "../zalo/rateLimit.js";
import { GroupEventType, type GroupEvent } from "../zalo/zcaTypes.js";
import { MessageStore, mapMessage } from "./store.js";
import { syncDirectory } from "./syncDirectory.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe("mapMessage", () => {
  it("preserves text and turns object content into searchable text plus attachment", () => {
    const text = mapMessage(messageFixture({ msgId: "m1", msgType: "text", uidFrom: "u1", dName: "Minh", ts: "1", content: "xin chào" }, "g1"));
    const attachment = mapMessage(messageFixture({ msgId: "m2", msgType: "file", ts: "2", content: { href: "https://zalo", title: "Ảnh", description: "Mô tả", thumb: "", childnumber: 0, action: "", params: "{\"a\":1}", type: "file" } }, "g1"));
    expect(text.text).toBe("xin chào");
    expect(text.attachment).toBeNull();
    expect(text.type).toBe("group");
    expect(mapMessage(userMessageFixture()).type).toBe("user");
    expect(text.msgType).toBe("text");
    expect(attachment.text).toBe("Ảnh · Mô tả");
    expect(attachment.attachment).toMatchObject({ href: "https://zalo", params: "{\"a\":1}" });
  });
});

describe("MessageStore batching", () => {
  it("does not ask group info once per message for one new thread", async () => {
    vi.useFakeTimers();
    const client = new FakeZaloClient();
    const known = new Set<string>();
    const pool = withConnect({ query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.startsWith("INSERT INTO threads")) { const id = String(values?.[0]); const inserted = !known.has(id); known.add(id); return { rows: [{ inserted }] }; }
      return { rows: [] };
    }) });
    const store = new MessageStore(pool as never, 1, new ZaloRateLimit(client));
    await Promise.all(Array.from({ length: 100 }, (_, index) => store.saveMessage(messageFixture({ msgId: `m-${index}`, ts: String(index), content: "hello" }, "new-group"))));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.calls.filter((call) => call.startsWith("getGroupInfo:"))).toHaveLength(1);
    vi.useRealTimers();
  });

  it("applies membership tag rules only for a newly created user thread, and a failure does not drop the message", async () => {
    vi.useFakeTimers();
    const known = new Set<string>();
    let failRules = false;
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const pool = withConnect({ query: vi.fn(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (sql.startsWith("INSERT INTO threads")) { const id = String(values?.[0]); const inserted = !known.has(id); known.add(id); return { rows: [{ inserted }] }; }
      if (sql.includes("membership_tag_rules") && failRules) throw Object.assign(new Error("boom"), { code: "57P01" });
      if (sql.startsWith("INSERT INTO messages")) return { rows: [{ msg_id: values?.[0] }] };
      return { rows: [] };
    }) });
    const saved = vi.fn();
    const store = new MessageStore(pool as never, 1, new ZaloRateLimit(new FakeZaloClient()), undefined, saved);
    const rulesFor = () => queries.filter(({ sql }) => sql.includes("membership_tag_rules")).map(({ values }) => values);

    await store.saveMessage(userMessageFixture({ msgId: "u-1" }, "u-new"));
    await store.saveMessage(userMessageFixture({ msgId: "u-2" }, "u-new"));
    await store.saveMessage(messageFixture({ msgId: "g-1", content: "hi" }, "g-new"));
    expect(rulesFor()).toEqual([["u-new"]]);

    failRules = true;
    await expect(store.saveMessage(userMessageFixture({ msgId: "u-3" }, "u-other"))).resolves.toBeUndefined();
    expect(saved).toHaveBeenCalledWith("u-3");
    vi.useRealTimers();
  });

  it("flushInfo persists creator, admin, and current members and uses totalMember", async () => {
    const group = groupInfoFixture({
      creatorId: "creator",
      adminIds: ["admin"],
      memberIds: [],
      currentMems: [{ id: "member", dName: "Member", zaloName: "Member", avatar: "", avatar_25: "", accountStatus: 0, type: 0 }],
      totalMember: 12,
    });
    const pool = withConnect({ query: vi.fn<(sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>(async () => ({ rows: [] })) });
    const api = { getGroupInfo: vi.fn(async () => ({ "group-1": group })), getUserInfo: vi.fn(async () => ({})) };
    const store = new MessageStore(pool as never, 1, api as never);
    store.queueInfo("group-1");
    await store.flush();

    const memberRows = pool.query.mock.calls.filter(([sql]) => String(sql).startsWith("INSERT INTO members")).map(([, values]) => values);
    expect(memberRows).toEqual(expect.arrayContaining([
      ["group-1", "creator", "creator"],
      ["group-1", "admin", "admin"],
      ["group-1", "member", "member"],
    ]));
    const threadUpdate = pool.query.mock.calls.find(([sql]) => String(sql).startsWith("UPDATE threads SET name="));
    expect(threadUpdate?.[1]?.[3]).toBe(12);
  });

  it("flushInfo keeps creator and admins when memberIds is missing", async () => {
    const group = groupInfoMissing(["memberIds", "currentMems", "totalMember"], { creatorId: "creator", adminIds: ["admin"] });
    const pool = withConnect({ query: vi.fn<(sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>(async () => ({ rows: [] })) });
    const api = { getGroupInfo: vi.fn(async () => ({ "group-1": group })), getUserInfo: vi.fn(async () => ({})) };
    const store = new MessageStore(pool as never, 1, api as never);
    store.queueInfo("group-1");
    await store.flush();

    const memberRows = pool.query.mock.calls.filter(([sql]) => sql.startsWith("INSERT INTO members")).map(([, values]) => values);
    expect(memberRows).toEqual([["group-1", "admin", "admin"], ["group-1", "creator", "creator"]]);
    expect(pool.query.mock.calls.find(([sql]) => sql.startsWith("UPDATE threads SET name="))?.[1]?.[3]).toBe(2);
  });

});

describe("MessageStore thread info retries", () => {
  const timeout = () => new Error("Zalo command timed out");
  const setupInfo = () => {
    vi.useFakeTimers();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const api = {
      getGroupInfo: vi.fn<(ids: string[]) => Promise<Record<string, unknown>>>(async () => ({ "group-1": groupInfoFixture() })),
      getUserInfo: vi.fn<(ids: string[]) => Promise<Record<string, unknown>>>(async () => ({ "user-1_0": { displayName: "Bạn" } })),
    };
    const pool = withConnect({ query: vi.fn<(sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>(async () => ({ rows: [] })) });
    const alert = vi.fn(async () => undefined);
    const store = new MessageStore(pool as never, 1, api as never, { alert });
    const lines = () => errors.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    return { api, pool, alert, store, lines };
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("retries after 60s, 120s, 240s and then gives up after four calls", async () => {
    const { api, alert, store, lines } = setupInfo();
    api.getGroupInfo.mockRejectedValue(timeout());
    store.queueInfo("group-1");
    for (const [index, wait] of [60_000, 60_000, 120_000, 240_000].entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(api.getGroupInfo).toHaveBeenCalledTimes(index);
      // Sự kiện mới trong lúc chờ không được làm mới số lần thử.
      store.queueInfo("group-1");
      await vi.advanceTimersByTimeAsync(1);
      expect(api.getGroupInfo).toHaveBeenCalledTimes(index + 1);
    }
    store.queueInfo("group-1");
    await vi.advanceTimersByTimeAsync(1_800_000);
    expect(api.getGroupInfo).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith("thread_info_failed");
    expect(lines().filter((line) => line.level === "warn")).toHaveLength(4);
    expect(lines().filter((line) => line.level === "error")).toHaveLength(1);
  });

  it("does not retry a non-connection error, logs only its code, and alerts at most once an hour", async () => {
    const { api, alert, store, lines } = setupInfo();
    api.getGroupInfo.mockRejectedValue(Object.assign(new Error("bí mật"), { code: 114 }));
    store.queueInfo("group-1");
    await vi.advanceTimersByTimeAsync(60_000);
    store.queueInfo("group-2");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(api.getGroupInfo).toHaveBeenCalledTimes(2);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(lines())).not.toContain("bí mật");
    expect(lines()[0]).toMatchObject({ level: "warn", code: "114" });

    await vi.advanceTimersByTimeAsync(3_600_000);
    store.queueInfo("group-3");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it("retries a database connection error without refetching users", async () => {
    const { api, pool, store } = setupInfo();
    pool.query.mockRejectedValueOnce(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    store.queueInfo("group-1", "group");
    store.queueInfo("user-1", "user");
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.getGroupInfo).toHaveBeenCalledTimes(2);
    expect(api.getUserInfo).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not refetch groups when only the user part fails", async () => {
    const { api, store } = setupInfo();
    api.getUserInfo.mockRejectedValueOnce(new TypeError("fetch failed"));
    store.queueInfo("group-1", "group");
    store.queueInfo("user-1", "user");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.getGroupInfo).toHaveBeenCalledTimes(1);
    expect(api.getUserInfo).toHaveBeenCalledTimes(2);
  });

  it("fetches a newly queued thread after 60s even while another waits longer", async () => {
    const { api, store } = setupInfo();
    api.getGroupInfo.mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout());
    store.queueInfo("group-1");
    await vi.advanceTimersByTimeAsync(120_000); // hai lần hỏng, lần sau cách 120s
    store.queueInfo("group-2");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.getGroupInfo).toHaveBeenLastCalledWith(["group-2"]);
  });
});

describe("MessageStore.saveGroupEvent by type", () => {
  const run = async (type: GroupEventType) => {
    const pool = { query: vi.fn<(sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>>(async () => ({ rows: [] })) };
    const store = new MessageStore(pool as never, 1, {} as never);
    const queued = vi.spyOn(store, "queueInfo").mockImplementation(() => undefined);
    await store.saveGroupEvent({ ...groupEventFixture(), type, act: type } as GroupEvent);
    const sql = pool.query.mock.calls.map(([text]) => text);
    return {
      events: sql.filter((text) => text.startsWith("INSERT INTO events")),
      members: sql.filter((text) => /^(INSERT INTO|UPDATE) members/.test(text)),
      renames: sql.filter((text) => text.startsWith("UPDATE threads SET name")),
      queued,
    };
  };

  const memberCases: Array<[GroupEventType, RegExp]> = [
    [GroupEventType.JOIN, /^INSERT INTO members .*'member',now\(\),null.*SET left_at=null$/],
    [GroupEventType.LEAVE, /^UPDATE members SET left_at=now\(\)/],
    [GroupEventType.REMOVE_MEMBER, /^UPDATE members SET left_at=now\(\)/],
    [GroupEventType.BLOCK_MEMBER, /^UPDATE members SET left_at=now\(\)/],
    [GroupEventType.ADD_ADMIN, /^INSERT INTO members .*'admin'.*SET role='admin'/],
    [GroupEventType.REMOVE_ADMIN, /^UPDATE members SET role='member'/],
  ];

  it.each(memberCases)("%s changes members as specified", async (type, expected) => {
    const result = await run(type);
    expect(result.events).toHaveLength(1);
    expect(result.members).toHaveLength(1);
    expect(result.members[0]).toMatch(expected);
    expect(result.renames).toHaveLength(0);
    expect(result.queued).toHaveBeenCalledOnce();
  });

  it("update renames the thread without touching members", async () => {
    const result = await run(GroupEventType.UPDATE);
    expect(result.events).toHaveLength(1);
    expect(result.members).toHaveLength(0);
    expect(result.renames).toHaveLength(1);
  });

  const handled = new Set<string>([...memberCases.map(([type]) => type), GroupEventType.UPDATE]);
  it.each(Object.values(GroupEventType).filter((type) => !handled.has(type)))("%s only records an event", async (type) => {
    const result = await run(type);
    expect(result.events).toHaveLength(1);
    expect(result.members).toHaveLength(0);
    expect(result.renames).toHaveLength(0);
    expect(result.queued).not.toHaveBeenCalled();
  });
});

describe.skipIf(!testDatabaseUrl)("MessageStore database", () => {
  // Database riêng: migrate.test.ts chạy song song và DROP SCHEMA public của database test.
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let client: Pool;

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "phase2_store");
    client = database.pool;
    await client.query("INSERT INTO accounts (zalo_uid,status) VALUES ('test-account','active')");
  });

  afterAll(async () => {
    await database?.drop();
  });

  it("marks a message as recalled when its recall was saved first, in the same chat only", async () => {
    const store = new MessageStore(client as never, 1, new ZaloRateLimit(new FakeZaloClient()));
    const undo = (id: string, thread: string) => store.saveUndo(undoFixture({ uidFrom: "u1", ts: String(Date.now()), content: { globalMsgId: id, cliMsgId: 1, deleteMsg: 1, srcId: 1, destId: 1 } } as never, thread));
    const message = (id: string) => messageFixture({ msgId: id, uidFrom: "u1", dName: "Minh", ts: String(Date.now()), content: "x" });
    const thread = message("901").threadId;
    await undo("901", thread);
    await undo("902", "chat-khac");
    for (const id of ["901", "902", "903"]) await store.saveMessage(message(id));
    const rows = (await client.query("SELECT msg_id, recalled_at IS NOT NULL AS gone FROM messages WHERE msg_id IN ('901','902','903') ORDER BY msg_id")).rows;
    await client.query("DELETE FROM messages WHERE msg_id IN ('901','902','903')");
    await client.query("DELETE FROM events WHERE type='undo'");
    expect(rows).toEqual([{ msg_id: "901", gone: true }, { msg_id: "902", gone: false }, { msg_id: "903", gone: false }]);
  });

  it("deduplicates msg_id and records undo", async () => {
    const store = new MessageStore(client as never, 1, new ZaloRateLimit(new FakeZaloClient()));
    const message = messageFixture({ msgId: "123", uidFrom: "u1", dName: "Minh", ts: String(Date.now()), content: "once" });
    await store.saveMessage(message);
    await store.saveMessage(message);
    await client.query("INSERT INTO message_transcripts (msg_id,status,text) VALUES ('123','done','x'), ('124','done','y')");
    await store.saveUndo(undoFixture({ uidFrom: "u1", ts: String(Date.now()), content: { globalMsgId: 123, cliMsgId: 1, deleteMsg: 1, srcId: 1, destId: 1 } }));
    await expect(client.query("SELECT count(*)::int AS count, bool_or(recalled_at IS NOT NULL) AS recalled FROM messages")).resolves.toMatchObject({ rows: [{ count: 1, recalled: true }] });
    await expect(client.query("SELECT type FROM events WHERE type='undo'")).resolves.toMatchObject({ rows: [{ type: "undo" }] });
    // Thu hồi thì chữ máy nghe được của đúng tin đó cũng mất.
    await expect(client.query("SELECT msg_id FROM message_transcripts")).resolves.toMatchObject({ rows: [{ msg_id: "124" }] });
    await store.saveGroupEvent(groupEventFixture());
    await store.saveGroupEvent(groupEventFixture(GroupEventType.LEAVE));
    await expect(client.query("SELECT left_at IS NOT NULL AS left FROM members WHERE thread_id='group-1' AND uid='member'")).resolves.toMatchObject({ rows: [{ left: true }] });
  });

  it("tags the private chat of a current group member when the thread is created", async () => {
    await client.query("INSERT INTO people (uid) VALUES ('member-dm'),('stranger-dm')");
    await client.query("INSERT INTO threads (id,account_id,type,name) VALUES ('g-rule',1,'group','Nhóm luật')");
    await client.query("INSERT INTO members (thread_id,uid,role) VALUES ('g-rule','member-dm','member')");
    await client.query("INSERT INTO tags (name) VALUES ('g-rule-tag'),('dm-rule-tag')");
    await client.query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ('g-rule','g-rule-tag','manual')");
    await client.query("INSERT INTO membership_tag_rules (group_tag,dm_tag) VALUES ('g-rule-tag','dm-rule-tag')");
    const store = new MessageStore(client as never, 1, new ZaloRateLimit(new FakeZaloClient()));
    vi.spyOn(store, "queueInfo").mockImplementation(() => undefined);
    await store.saveMessage(userMessageFixture({ msgId: "dm-1", uidFrom: "member-dm", ts: String(Date.now()) }, "member-dm"));
    await store.saveMessage(userMessageFixture({ msgId: "dm-2", uidFrom: "stranger-dm", ts: String(Date.now()) }, "stranger-dm"));
    await expect(client.query("SELECT thread_id,tag,source FROM thread_tags WHERE tag='dm-rule-tag'")).resolves.toMatchObject({ rows: [{ thread_id: "member-dm", tag: "dm-rule-tag", source: "membership" }] });
  });

  it("applies admin and join events against the real schema", async () => {
    const store = new MessageStore(client as never, 1, new ZaloRateLimit(new FakeZaloClient()));
    vi.spyOn(store, "queueInfo").mockImplementation(() => undefined);
    const member = () => client.query("SELECT role, left_at IS NULL AS present FROM members WHERE thread_id='group-3' AND uid='member'");
    await store.saveGroupEvent(groupEventFixture(GroupEventType.ADD_ADMIN, "group-3"));
    await expect(member()).resolves.toMatchObject({ rows: [{ role: "admin", present: true }] });
    await store.saveGroupEvent(groupEventFixture(GroupEventType.REMOVE_ADMIN, "group-3"));
    await expect(member()).resolves.toMatchObject({ rows: [{ role: "member", present: true }] });
    await store.saveGroupEvent(groupEventFixture(GroupEventType.BLOCK_MEMBER, "group-3"));
    await expect(member()).resolves.toMatchObject({ rows: [{ present: false }] });
    await store.saveGroupEvent(groupEventFixture(GroupEventType.JOIN, "group-3"));
    await expect(member()).resolves.toMatchObject({ rows: [{ present: true }] });
    await store.saveGroupEvent(groupEventFixture(GroupEventType.UPDATE, "group-3"));
    await expect(client.query("SELECT name FROM threads WHERE id='group-3'")).resolves.toMatchObject({ rows: [{ name: "Nhóm mới" }] });
  });

  it("records an undo for an unseen thread and syncs the directory against the real schema", async () => {
    const group = groupInfoFixture({ groupId: "group-2", name: "Bếp nhóm", creatorId: "creator", adminIds: ["admin"] });
    const api = {
      getAllGroups: vi.fn(async () => allGroupsFixture(["group-2"])),
      getGroupInfo: vi.fn(async () => ({ "group-2": group })),
      getUserInfo: vi.fn(async () => ({})),
    };
    const store = new MessageStore(client as never, 1, api as never);
    await store.saveUndo(undoFixture({}, "unseen-thread"));
    await expect(client.query("SELECT count(*)::int AS count FROM events WHERE thread_id='unseen-thread'")).resolves.toMatchObject({ rows: [{ count: 1 }] });

    await expect(syncDirectory(client as never, 1, api as never)).resolves.toBe(true);
    await expect(syncDirectory(client as never, 1, api as never)).resolves.toBe(false);
    store.queueInfo("group-2");
    await store.flush();
    await expect(client.query("SELECT uid,role FROM members WHERE thread_id='group-2' ORDER BY uid")).resolves.toMatchObject({ rows: [{ uid: "admin", role: "admin" }, { uid: "creator", role: "creator" }] });
    await expect(client.query("SELECT info_synced_at IS NOT NULL AS synced FROM threads WHERE id='group-2'")).resolves.toMatchObject({ rows: [{ synced: true }] });
  });

  describe("flushGroups member departures", () => {
    const flush = async (pool: Pool, id: string, group: ReturnType<typeof groupWithMembers>) => {
      const api = { getGroupInfo: vi.fn(async () => ({ [id]: group })), getUserInfo: vi.fn(async () => ({})) };
      const store = new MessageStore(pool as never, 1, api as never);
      store.queueInfo(id);
      await store.flush();
    };
    const left = async (id: string) => Object.fromEntries((await client.query<{ uid: string; left: boolean }>("SELECT uid, left_at IS NOT NULL AS left FROM members WHERE thread_id=$1 ORDER BY uid", [id])).rows.map((row) => [row.uid, row.left]));
    const thread = (id: string) => client.query("INSERT INTO threads (id,account_id,type) VALUES ($1,1,'group')", [id]);

    it("marks a member missing from a complete list as left, and clears it when they return", async () => {
      await thread("f-leave");
      await flush(client, "f-leave", groupWithMembers("f-leave", ["A", "B", "C"]));
      await expect(left("f-leave")).resolves.toEqual({ A: false, B: false, C: false });
      await flush(client, "f-leave", groupWithMembers("f-leave", ["A", "B"]));
      await expect(left("f-leave")).resolves.toEqual({ A: false, B: false, C: true });
      await flush(client, "f-leave", groupWithMembers("f-leave", ["A", "B", "C"]));
      await expect(left("f-leave")).resolves.toEqual({ A: false, B: false, C: false });
    });

    it("marks nobody as left when the list is incomplete", async () => {
      await thread("f-partial");
      await flush(client, "f-partial", groupWithMembers("f-partial", ["A", "B", "C"]));
      await flush(client, "f-partial", groupWithMembers("f-partial", ["A", "B"], 3));
      await expect(left("f-partial")).resolves.toEqual({ A: false, B: false, C: false });
    });

    it("rolls back the whole group when a write fails midway, and takes the infoFailed path", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await thread("f-rollback");
      await flush(client, "f-rollback", groupWithMembers("f-rollback", ["A", "B", "C"]));
      await flush(failOnQuery(client, "UPDATE members SET left_at=now()"), "f-rollback", groupWithMembers("f-rollback", ["A", "B"], 2, { name: "Tên mới" }));
      await expect(left("f-rollback")).resolves.toEqual({ A: false, B: false, C: false });
      await expect(client.query("SELECT name, member_count FROM threads WHERE id='f-rollback'")).resolves.toMatchObject({ rows: [{ name: "Nhóm f-rollback", member_count: 3 }] });
      expect(client.idleCount).toBe(client.totalCount);
      expect(errors.mock.calls.map(([line]) => String(line)).some((line) => line.includes("could not refresh thread info") && line.includes("f-rollback"))).toBe(true);
      vi.restoreAllMocks();
    });
  });
});
