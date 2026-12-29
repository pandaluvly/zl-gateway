import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase } from "../test/database.js";
import { ProfileSync, writeProfile } from "./profiles.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)("profile sync", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const names = async (uid: string) => (await query("SELECT display_name, zalo_name, contact_name, profile_synced_at IS NOT NULL AS synced FROM people WHERE uid=$1", [uid])).rows[0] as Record<string, unknown>;
  const synced = async () => (await query("SELECT count(*)::int AS n FROM people WHERE profile_synced_at IS NOT NULL")).rows[0] as { n: number };
  /** `count` người chưa có tên trong một nhóm. */
  const members = async (prefix: string, count: number, group = "g-im") => {
    await query("INSERT INTO people (uid) SELECT $1 || n FROM generate_series(1,$2::int) n", [prefix, count]);
    await query("INSERT INTO members (thread_id,uid,role) SELECT $1, $2 || n, 'member' FROM generate_series(1,$3::int) n", [group, prefix, count]);
  };
  const answer = async (ids: string[]) => Object.fromEntries(ids.map((id) => [`${id}_0`, { displayName: `Tên ${id}`, zaloName: `Tên ${id}` }]));
  const api = (getProfiles: (ids: string[]) => Promise<Record<string, unknown>>) => ({ getProfiles: vi.fn(getProfiles) });
  const sync = (fake: ReturnType<typeof api>) => new ProfileSync(database.pool, fake as never);

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "profile_sync");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('1')");
  });
  afterAll(async () => { await database?.drop(); });
  beforeEach(async () => {
    await query("TRUNCATE people, threads CASCADE");
    await query("INSERT INTO threads (id,account_id,type,name,last_message_at) VALUES ('g-im',1,'group','Im',null), ('g-moi',1,'group','Mới',now())");
  });

  it("keeps the saved name apart from the Zalo name, and drops it when it is gone", async () => {
    await writeProfile(database.pool, "u", { displayName: "Anh Phúc", zaloName: "Phuc" });
    expect(await names("u")).toEqual({ display_name: "Phuc", zalo_name: "Phuc", contact_name: "Anh Phúc", synced: true });
    await writeProfile(database.pool, "u", {});
    expect(await names("u")).toMatchObject({ display_name: "Phuc", contact_name: "Anh Phúc" });
    await writeProfile(database.pool, "u", { displayName: "Phuc", zaloName: "Phuc" });
    expect(await names("u")).toMatchObject({ display_name: "Phuc", zalo_name: "Phuc", contact_name: null });
  });

  it("keeps what it got when Zalo refuses, does not retry at once, and goes on from there next time", async () => {
    await members("a", 60);
    let calls = 0;
    const refusing = api(async (ids) => { if ((calls += 1) === 3) throw new Error("Vượt quá số request cho phép"); return answer(ids); });
    await expect(sync(refusing).pass()).resolves.toEqual({ asked: 40, failed: true });
    expect(refusing.getProfiles).toHaveBeenCalledTimes(3);
    expect(await synced()).toEqual({ n: 40 });
    const next = api(answer);
    await expect(sync(next).pass()).resolves.toEqual({ asked: 20, failed: false });
    expect(next.getProfiles).toHaveBeenCalledTimes(1);
    expect((await query("SELECT 1 FROM people WHERE display_name IS NULL")).rows).toEqual([]);
  });

  it("asks at most 40 batches an hour, also across restarts", async () => {
    await members("b", 900);
    const fake = api(answer);
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 800, failed: false });
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 0, failed: false });
    expect(fake.getProfiles).toHaveBeenCalledTimes(40);
    await query("UPDATE people SET profile_synced_at = profile_synced_at - interval '61 minutes'");
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 100, failed: false });
  });

  it("asks about private chats first, then nameless people in active groups", async () => {
    await members("im", 20);
    await members("moi", 20, "g-moi");
    await query("INSERT INTO people (uid,display_name) SELECT 'dm' || n, 'Có tên' FROM generate_series(1,20) n");
    await query("INSERT INTO threads (id,account_id,type) SELECT 'dm' || n, 1, 'user' FROM generate_series(1,20) n");
    const fake = api(answer);
    await sync(fake).pass();
    expect(fake.getProfiles.mock.calls.map(([ids]) => [...new Set(ids.map((id) => id.replace(/\d+$/, "")))])).toEqual([["dm"], ["moi"], ["im"]]);
  });

  it("does not ask again about people Zalo did not answer for, people who left, or fresh names", async () => {
    await members("c", 3);
    await query("UPDATE members SET left_at = now() WHERE uid = 'c2'");
    await query("UPDATE people SET profile_synced_at = now() - interval '2 days' WHERE uid = 'c3'");
    // Người lạ trong câu trả lời thì không ghi.
    const fake = api(async () => ({ "la_0": { displayName: "Lạ", zaloName: "Lạ" } }));
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 1, failed: false });
    expect(fake.getProfiles).toHaveBeenCalledWith(["c1"]);
    expect(await names("c1")).toMatchObject({ display_name: null, synced: true });
    expect(await names("la")).toBeUndefined();
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 0, failed: false });
    await query("UPDATE people SET profile_synced_at = now() - interval '8 days' WHERE uid = 'c3'");
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 1, failed: false });
  });

  it("stops between batches", async () => {
    await members("d", 60);
    const fake = api(answer);
    const running = sync(fake);
    fake.getProfiles.mockImplementationOnce(async (ids) => { running.stop(); return answer(ids); });
    await running.pass();
    expect(fake.getProfiles).toHaveBeenCalledTimes(1);
  });
});
