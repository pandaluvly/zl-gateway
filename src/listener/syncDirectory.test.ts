import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDatabase } from "../test/database.js";
import { failOnQuery, withConnect } from "../test/fakePool.js";
import { allGroupsFixture, groupInfoFixture, groupInfoMissing, groupWithMembers, type GroupInfoEntry } from "../test/zcaFixtures.js";
import { syncDirectory } from "./syncDirectory.js";

type DirectoryState = { directory_synced_at: Date | null; has_threads: boolean };

function setup(state: DirectoryState, force = false, override?: GroupInfoEntry) {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const pool = withConnect({
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      queries.push({ sql, values });
      if (sql.startsWith("SELECT directory_synced_at")) return { rows: [state] };
      return { rows: [] };
    }),
  });
  const group = override ?? groupInfoFixture({
    creatorId: "creator",
    adminIds: ["admin"],
    memberIds: [],
    currentMems: [{ id: "member", dName: "Member", zaloName: "Member", avatar: "", avatar_25: "", accountStatus: 0, type: 0 }],
    totalMember: 9,
  });
  const api = {
    getAllGroups: vi.fn(async () => allGroupsFixture(["group-1"])),
    getGroupInfo: vi.fn(async () => ({ "group-1": group })),
    getUserInfo: vi.fn(async () => ({})),
  };
  return { pool, api, queries, run: () => syncDirectory(pool as never, 1, api as never, force) };
}

describe("syncDirectory full-scan conditions", () => {
  it("scans an account that has no threads and persists all known member roles", async () => {
    const context = setup({ directory_synced_at: new Date(), has_threads: false });
    await expect(context.run()).resolves.toBe(true);

    const memberRows = context.queries.filter(({ sql }) => sql.startsWith("INSERT INTO members")).map(({ values }) => values);
    expect(memberRows).toEqual(expect.arrayContaining([
      ["group-1", "creator", "creator"],
      ["group-1", "admin", "admin"],
      ["group-1", "member", "member"],
    ]));
    const threadRow = context.queries.find(({ sql }) => sql.startsWith("INSERT INTO threads"));
    expect(threadRow?.values?.[5]).toBe(9);
    expect(context.queries.some(({ sql }) => sql.startsWith("UPDATE accounts SET directory_synced_at"))).toBe(true);
  });

  it("scans when the last successful full scan is at least seven days old", async () => {
    const context = setup({ directory_synced_at: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000), has_threads: true });
    await expect(context.run()).resolves.toBe(true);
    expect(context.api.getAllGroups).toHaveBeenCalledOnce();
  });

  it("scans when no full scan has ever succeeded, even though threads exist", async () => {
    const context = setup({ directory_synced_at: null, has_threads: true });
    await expect(context.run()).resolves.toBe(true);
    expect(context.api.getAllGroups).toHaveBeenCalledOnce();
  });

  it("does not record the full scan when any step fails", async () => {
    const context = setup({ directory_synced_at: null, has_threads: true });
    context.api.getUserInfo.mockRejectedValueOnce(new Error("temporary"));
    await expect(context.run()).rejects.toThrow("temporary");
    expect(context.queries.some(({ sql }) => sql.startsWith("UPDATE accounts SET directory_synced_at"))).toBe(false);
  });

  it("keeps creator and admins when memberIds is missing and counts them without totalMember", async () => {
    const group = groupInfoMissing(["memberIds", "currentMems", "totalMember"], { creatorId: "creator", adminIds: ["admin", "creator"] });
    const context = setup({ directory_synced_at: null, has_threads: false }, false, group);
    await context.run();
    const memberRows = context.queries.filter(({ sql }) => sql.startsWith("INSERT INTO members")).map(({ values }) => values);
    expect(memberRows).toEqual([["group-1", "admin", "admin"], ["group-1", "creator", "creator"]]);
    expect(context.queries.find(({ sql }) => sql.startsWith("INSERT INTO threads"))?.values?.[5]).toBe(2);
  });

  it("scans a recent account when forced", async () => {
    const context = setup({ directory_synced_at: new Date(), has_threads: true }, true);
    await expect(context.run()).resolves.toBe(true);
    expect(context.api.getAllGroups).toHaveBeenCalledOnce();
  });

  it("skips a recent account with threads when not forced", async () => {
    const context = setup({ directory_synced_at: new Date(), has_threads: true });
    await expect(context.run()).resolves.toBe(false);
    expect(context.api.getAllGroups).not.toHaveBeenCalled();
  });
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)("syncDirectory member departures (database)", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "sync_members");
    await database.pool.query("INSERT INTO accounts (zalo_uid,status) VALUES ('test-account','active')");
  });
  afterAll(async () => { await database?.drop(); });

  const sync = (pool: Pool, group: GroupInfoEntry) => syncDirectory(pool, 1, {
    getAllGroups: async () => allGroupsFixture([group.groupId]),
    getGroupInfo: async () => ({ [group.groupId]: group }),
    getUserInfo: async () => ({}),
  } as never, true);
  const left = async (id: string) => Object.fromEntries((await database.pool.query<{ uid: string; left: boolean }>("SELECT uid, left_at IS NOT NULL AS left FROM members WHERE thread_id=$1 ORDER BY uid", [id])).rows.map((row) => [row.uid, row.left]));

  it("marks a member missing from a complete list as left, and clears it when they return", async () => {
    await sync(database.pool, groupWithMembers("g-leave", ["A", "B", "C"]));
    await expect(left("g-leave")).resolves.toEqual({ A: false, B: false, C: false });
    await sync(database.pool, groupWithMembers("g-leave", ["A", "B"]));
    await expect(left("g-leave")).resolves.toEqual({ A: false, B: false, C: true });
    await sync(database.pool, groupWithMembers("g-leave", ["A", "B", "C"]));
    await expect(left("g-leave")).resolves.toEqual({ A: false, B: false, C: false });
  });

  it("marks nobody as left when the list is incomplete", async () => {
    await sync(database.pool, groupWithMembers("g-partial", ["A", "B", "C"]));
    await sync(database.pool, groupWithMembers("g-partial", ["A", "B"], 3));
    await expect(left("g-partial")).resolves.toEqual({ A: false, B: false, C: false });
    await sync(database.pool, groupWithMembers("g-partial", ["A", "B"], 0));
    await expect(left("g-partial")).resolves.toEqual({ A: false, B: false, C: false });
  });

  it("does not touch members of other groups", async () => {
    await sync(database.pool, groupWithMembers("g-other", ["A", "Z"]));
    await sync(database.pool, groupWithMembers("g-leave2", ["A", "B"]));
    await sync(database.pool, groupWithMembers("g-leave2", ["A"]));
    await expect(left("g-other")).resolves.toEqual({ A: false, Z: false });
    await expect(left("g-leave2")).resolves.toEqual({ A: false, B: true });
  });

  it("rolls back a group whose write fails midway and releases the connection", async () => {
    await sync(database.pool, groupWithMembers("g-rollback", ["A", "B", "C"]));
    const renamed = groupWithMembers("g-rollback", ["A", "B"], 2, { name: "Tên mới" });
    await expect(sync(failOnQuery(database.pool, "UPDATE members SET left_at=now()"), renamed)).rejects.toThrow("boom");
    await expect(left("g-rollback")).resolves.toEqual({ A: false, B: false, C: false });
    await expect(database.pool.query("SELECT name FROM threads WHERE id='g-rollback'")).resolves.toMatchObject({ rows: [{ name: "Nhóm g-rollback" }] });
    expect(database.pool.idleCount).toBe(database.pool.totalCount);

    await expect(sync(failOnQuery(database.pool, "INSERT INTO members"), groupWithMembers("g-new", ["A", "B"]))).rejects.toThrow("boom");
    await expect(database.pool.query("SELECT count(*)::int AS n FROM threads WHERE id='g-new'")).resolves.toMatchObject({ rows: [{ n: 0 }] });
  });
});
