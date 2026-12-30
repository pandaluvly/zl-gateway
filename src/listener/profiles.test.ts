import { readFile } from "node:fs/promises";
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
    await writeProfile(database.pool, "u", { zaloName: "Phuc mới" });
    expect(await names("u")).toMatchObject({ display_name: "Phuc mới", contact_name: "Anh Phúc" });
    await writeProfile(database.pool, "u", { displayName: "Phuc", zaloName: "Phuc" });
    expect(await names("u")).toMatchObject({ display_name: "Phuc", zalo_name: "Phuc", contact_name: null });
  });

  it("keeps what it got when Zalo refuses everything, stops after two single tries, and goes on from there next time", async () => {
    await members("a", 60);
    let calls = 0;
    const refusing = api(async (ids) => { if ((calls += 1) >= 3) throw new Error("Vượt quá số request cho phép"); return answer(ids); });
    await expect(sync(refusing).pass()).resolves.toEqual({ asked: 40, failed: true });
    expect(refusing.getProfiles.mock.calls.map(([ids]) => ids.length)).toEqual([20, 20, 20, 1, 1]);
    expect(await synced()).toEqual({ n: 40 });
    const next = api(answer);
    await expect(sync(next).pass()).resolves.toEqual({ asked: 20, failed: false });
    expect(next.getProfiles).toHaveBeenCalledTimes(1);
    expect((await query("SELECT 1 FROM people WHERE display_name IS NULL")).rows).toEqual([]);
  });

  it("asks at most 40 batches an hour, also across restarts", async () => {
    await members("b", 900);
    await query("UPDATE people SET profile_synced_at = now() WHERE uid IN (SELECT uid FROM people LIMIT 760)");
    const fake = api(answer);
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 40, failed: false });
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 0, failed: false });
    expect(fake.getProfiles).toHaveBeenCalledTimes(2);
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

  it("goes past private chats Zalo refuses, and narrows down to the people it refuses", async () => {
    await query("INSERT INTO people (uid) SELECT 'dm' || n FROM generate_series(1,40) n");
    await query("INSERT INTO threads (id,account_id,type) SELECT 'dm' || n, 1, 'user' FROM generate_series(1,40) n");
    await members("e", 60);
    // Mỗi lô chat riêng đều có người bị từ chối: đúng cảnh thật ngày 30/12/2026.
    const bad = new Set(["dm1", "dm2", "dm3"]);
    const fake = api(async (ids) => { if (ids.length > 5 ? ids.some((id) => id.startsWith("dm")) : ids.some((id) => bad.has(id))) throw new Error("Vượt quá số request cho phép"); return answer(ids); });
    const running = sync(fake);
    const first = await running.pass();
    expect(first.failed).toBe(false);
    expect((await query("SELECT count(*)::int AS n FROM people WHERE uid LIKE 'e%' AND display_name IS NOT NULL")).rows).toEqual([{ n: 60 }]);
    for (let pass = 0; pass < 6; pass += 1) await running.pass();
    expect((await query("SELECT uid FROM people WHERE display_name IS NULL ORDER BY uid")).rows).toEqual([{ uid: "dm1" }, { uid: "dm2" }, { uid: "dm3" }]);
    fake.getProfiles.mockClear();
    await running.pass();
    expect(fake.getProfiles.mock.calls.map(([ids]) => ids.length)).toEqual([1, 1, 1]);
  });

  it("counts refused calls in the 40 calls of a pass", async () => {
    await members("k", 900);
    const fake = api(async (ids) => { if (ids.length > 1) throw new Error("no"); return answer(ids); });
    await expect(sync(fake).pass()).resolves.toEqual({ asked: 20, failed: false });
    expect(fake.getProfiles).toHaveBeenCalledTimes(40);
  });

  it("does not take an empty answer for a full batch as asked, and saves the rest when one name cannot be stored", async () => {
    await members("f", 20);
    await expect(sync(api(async () => ({}))).pass()).resolves.toEqual({ asked: 0, failed: true });
    expect(await synced()).toEqual({ n: 0 });
    await expect(sync(api(async (ids) => ({ ...await answer(ids), f1_0: { displayName: "x\u0000", zaloName: "x\u0000" } }))).pass()).resolves.toEqual({ asked: 20, failed: false });
    expect((await query("SELECT uid FROM people WHERE display_name IS NULL")).rows).toEqual([{ uid: "f1" }]);
  });

  it("does not take an empty answer for a small batch as asked", async () => {
    await members("s", 7);
    await expect(sync(api(async () => ({}))).pass()).resolves.toEqual({ asked: 0, failed: true });
    expect(await synced()).toEqual({ n: 0 });
  });

  it("does not write or ask on when stopped while trying single people", async () => {
    await members("t", 40);
    const fake = api(async () => { throw new Error("no"); });
    const running = sync(fake);
    fake.getProfiles.mockImplementationOnce(async () => { throw new Error("no"); }).mockImplementationOnce(async (ids) => { running.stop(); return answer(ids); });
    await running.pass();
    expect(fake.getProfiles).toHaveBeenCalledTimes(2);
    expect(await synced()).toEqual({ n: 0 });
  });

  it("sees a full block behind single people as stuck, but not people already known to be refused", async () => {
    await members("v", 3);
    const fake = api(async () => { throw new Error("no"); });
    const running = sync(fake);
    const state = running as unknown as { sizes: Map<string, number>; newlyRefused: boolean };
    for (const uid of ["v1", "v2", "v3"]) state.sizes.set(uid, 1);
    await expect(running.pass()).resolves.toEqual({ asked: 0, failed: true });
    expect(state.newlyRefused).toBe(true);
    await expect(running.pass()).resolves.toEqual({ asked: 0, failed: true });
    expect(state.newlyRefused).toBe(false);
  });

  it("waits while Zalo is not connected, and tells the owner once after three passes with nothing", async () => {
    await members("h", 100);
    const fake = api(async () => { throw new Error("down"); });
    let ready = false;
    const stuck = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const running = new ProfileSync(database.pool, fake as never, () => ready, stuck);
    const again = vi.spyOn(running as unknown as { again: (ms: number) => void }, "again");
    try {
      running.start();
      expect(fake.getProfiles).not.toHaveBeenCalled();
      ready = true;
      for (const [index, wait] of [60_000, 3_600_000, 3_600_000, 3_600_000].entries()) {
        expect(stuck).toHaveBeenCalledTimes(index >= 3 ? 1 : 0);
        await vi.advanceTimersByTimeAsync(wait);
        await vi.waitFor(() => { expect(fake.getProfiles).toHaveBeenCalledTimes(3 * (index + 1)); expect(again).toHaveBeenCalledTimes(index + 2); });
      }
      expect(stuck).toHaveBeenCalledTimes(1);
    } finally {
      running.stop();
      vi.useRealTimers();
    }
  });

  it("moves saved names the old version left in display_name out of reach of narrow keys", async () => {
    await query("INSERT INTO people (uid,display_name,zalo_name) VALUES ('cu','Chú Ba chủ nhà','Ba'), ('giong','Lan','Lan'), ('chi-tin','Tú',null)");
    const sql = await readFile(new URL("../db/migrations/0021_people_contact_name.sql", import.meta.url), "utf8");
    await query(sql.slice(sql.indexOf("UPDATE people")));
    expect((await query("SELECT uid,display_name,contact_name FROM people ORDER BY uid")).rows).toEqual([
      { uid: "chi-tin", display_name: "Tú", contact_name: null }, { uid: "cu", display_name: "Ba", contact_name: "Chú Ba chủ nhà" }, { uid: "giong", display_name: "Lan", contact_name: null }]);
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
