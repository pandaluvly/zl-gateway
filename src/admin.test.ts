import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as admin from "./admin.js";
import { adminCommands, runAdminCommand } from "./adminCommands.js";
import { createTestDatabase } from "./test/database.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!testDatabaseUrl)("admin commands", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const tagsOf = async (id: string) => (await query("SELECT tag,source FROM thread_tags WHERE thread_id=$1 ORDER BY tag", [id])).rows;

  /** Chạy như CLI; pool.end bị bỏ qua để dùng lại database. */
  const cli = async (name: string, ...args: string[]) => {
    const out: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => { out.push(String(line)); });
    vi.spyOn(console, "error").mockImplementation((line) => { errors.push(String(line)); });
    const command = adminCommands[name];
    if (!command) throw new Error(`unknown command ${name}`);
    process.exitCode = undefined;
    await runAdminCommand(command, args, () => ({ query: database.pool.query.bind(database.pool), end: async () => undefined }) as never);
    const code = process.exitCode;
    process.exitCode = undefined;
    vi.restoreAllMocks();
    return { out: out.join("\n"), errors: errors.join("\n"), code };
  };

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "phase4_admin");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('t1',1,'group','Bếp Đối tác'),('t2',1,'group','Gia đình')");
    // Migration không tạo sẵn nhãn: dựng nhãn và luật theo tên như chủ hộp thư tự làm.
    await query("INSERT INTO tags (name) VALUES ('bep'),('bep-noibo')");
    await query("INSERT INTO tag_rules (tag,name_regex) VALUES ('bep','bếp')");
    await query("INSERT INTO people (uid) VALUES ('u1')");
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => { await database?.drop(); });

  it("prints a new key once, lists it without the hash, and revokes it", async () => {
    const created = await cli("key:create", "--name", "bep", "--tags", "bep, bep-noibo");
    expect(created.out).toMatch(/^zg_[A-Za-z0-9_-]{43}$/);
    const hash = (await query("SELECT key_hash FROM api_keys")).rows[0].key_hash as string;
    const listed = await cli("key:list");
    expect(listed.out).toContain("bep\ttags=bep,bep-noibo");
    expect(listed.out).not.toContain(hash);
    expect(listed.out).not.toContain(created.out);
    expect((await cli("key:revoke", "--name", "bep")).code).toBeUndefined();
    expect((await cli("key:revoke", "--name", "bep")).code).toBe(1);
    expect((await cli("key:create", "--name", "bep", "--all")).code).toBe(1);
  });

  it("key:create --tasks / --tasks-read / --outbox grant permissions, key:list shows them, and the default is none", async () => {
    const plain = await cli("key:create", "--name", "reader", "--tags", "bep");
    const writer = await cli("key:create", "--name", "writer", "--tags", "bep", "--tasks");
    expect(plain.code).toBeUndefined();
    expect(writer.code).toBeUndefined();
    const readOnly = await cli("key:create", "--name", "weekly", "--tags", "bep", "--tasks-read");
    const drafter = await cli("key:create", "--name", "bot", "--tags", "bep", "--tasks", "--outbox");
    expect([readOnly.code, drafter.code]).toEqual([undefined, undefined]);
    expect((await query("SELECT name,can_read_tasks,can_write_tasks,can_draft FROM api_keys WHERE name IN ('reader','writer','weekly','bot') ORDER BY name")).rows).toEqual([
      { name: "bot", can_read_tasks: true, can_write_tasks: true, can_draft: true },
      { name: "reader", can_read_tasks: false, can_write_tasks: false, can_draft: false },
      { name: "weekly", can_read_tasks: true, can_write_tasks: false, can_draft: false },
      { name: "writer", can_read_tasks: true, can_write_tasks: true, can_draft: false },
    ]);
    const lines = (await cli("key:list")).out.split("\n");
    expect(lines.find((line) => line.startsWith("reader\t"))).toContain("\ttasks=no\toutbox=no\t");
    expect(lines.find((line) => line.startsWith("writer\t"))).toContain("\ttasks=write\toutbox=no\t");
    expect(lines.find((line) => line.startsWith("weekly\t"))).toContain("\ttasks=read\toutbox=no\t");
    expect(lines.find((line) => line.startsWith("bot\t"))).toContain("\ttasks=write\toutbox=yes\t");
    expect((await cli("key:create", "--name", "bad2", "--all", "--outbox=1")).code).toBe(1);
    expect((await cli("key:create", "--name", "bad", "--tasks=1")).code).toBe(1);
    expect((await query("SELECT 1 FROM api_keys WHERE name='bad'")).rows).toEqual([]);
  });

  it("key:create --events / --events-read set the event flags, --all does not, and key:list shows events=", async () => {
    for (const [name, flags] of [["ev-none", []], ["ev-emit", ["--events"]], ["ev-read", ["--events-read"]], ["ev-both", ["--events", "--events-read"]]] as const) {
      expect((await cli("key:create", "--name", name, "--all", ...flags)).code, name).toBeUndefined();
    }
    expect((await query("SELECT name,can_emit_events,can_read_events FROM api_keys WHERE name LIKE 'ev-%' ORDER BY name")).rows).toEqual([
      { name: "ev-both", can_emit_events: true, can_read_events: true },
      { name: "ev-emit", can_emit_events: true, can_read_events: false },
      { name: "ev-none", can_emit_events: false, can_read_events: false },
      { name: "ev-read", can_emit_events: false, can_read_events: true },
    ]);
    const lines = (await cli("key:list")).out.split("\n");
    for (const [name, label] of [["ev-none", "no"], ["ev-emit", "emit"], ["ev-read", "read"], ["ev-both", "both"]]) {
      expect(lines.find((line) => line.startsWith(`${name}\t`)), name).toContain(`\toutbox=no\tevents=${label}\t`);
    }
  });

  it("--manage brings the outbox permission along, --all does not turn it on, and key:list shows it", async () => {
    await cli("key:create", "--name", "mg-new", "--all", "--manage");
    await cli("key:create", "--name", "mg-old", "--all");
    const flags = async () => (await query("SELECT name,can_manage,can_draft FROM api_keys WHERE name LIKE 'mg-%' ORDER BY name")).rows;
    expect(await flags()).toEqual([{ name: "mg-new", can_manage: true, can_draft: true }, { name: "mg-old", can_manage: false, can_draft: false }]);
    expect((await cli("key:list")).out.split("\n").find((line) => line.startsWith("mg-old\t"))).toContain("\tmanage=no\t");
    expect((await cli("key:grant", "--name", "mg-old", "--manage")).code).toBeUndefined();
    expect((await flags())[1]).toEqual({ name: "mg-old", can_manage: true, can_draft: true });
    expect((await cli("key:list")).out.split("\n").find((line) => line.startsWith("mg-old\t"))).toContain("\tmanage=yes\t");
  });

  it("key:grant only turns flags on, keeps the key value, and refuses revoked, unknown or flag-less calls", async () => {
    const { out: key } = await cli("key:create", "--name", "job", "--tags", "bep", "--outbox");
    const before = (await query("SELECT key_hash FROM api_keys WHERE name='job'")).rows[0].key_hash as string;
    const flags = async () => (await query("SELECT can_emit_events,can_read_events,can_write_tasks,can_read_tasks,can_draft FROM api_keys WHERE name='job'")).rows[0];

    expect((await cli("key:grant", "--name", "job", "--events")).code).toBeUndefined();
    expect(await flags()).toEqual({ can_emit_events: true, can_read_events: false, can_write_tasks: false, can_read_tasks: false, can_draft: true });
    expect((await cli("key:grant", "--name", "job", "--tasks-read")).code).toBeUndefined();
    expect(await flags()).toEqual({ can_emit_events: true, can_read_events: false, can_write_tasks: false, can_read_tasks: true, can_draft: true });
    // --tasks kéo theo đọc việc, như key:create; cấp lại quyền đã có không tắt gì.
    expect((await cli("key:grant", "--name", "job", "--tasks", "--events-read", "--events")).code).toBeUndefined();
    expect(await flags()).toEqual({ can_emit_events: true, can_read_events: true, can_write_tasks: true, can_read_tasks: true, can_draft: true });
    expect((await query("SELECT key_hash FROM api_keys WHERE name='job'")).rows[0].key_hash).toBe(before);
    expect((await cli("key:list")).out).not.toContain(key);

    const none = await cli("key:grant", "--name", "job");
    expect(none.code).toBe(1);
    expect(none.errors).toContain("Chọn ít nhất một quyền");
    const unknown = await cli("key:grant", "--name", "khong-co", "--events");
    expect(unknown.code).toBe(1);
    expect(unknown.errors).toContain('Không có key nào tên "khong-co"');
    await cli("key:create", "--name", "old-job", "--all");
    await cli("key:revoke", "--name", "old-job");
    const revoked = await cli("key:grant", "--name", "old-job", "--events");
    expect(revoked.code).toBe(1);
    expect(revoked.errors).toContain("đã thu hồi");
    expect((await query("SELECT can_emit_events FROM api_keys WHERE name='old-job'")).rows).toEqual([{ can_emit_events: false }]);
    expect((await cli("key:grant", "job", "--events")).code).toBe(1); // tên phải qua --name
  });

  it.each([
    [["--name", "x"]],
    [["--name", "x", "--all", "--tags", "bep"]],
    [["--name", "x", "--tags", ""]],
    [["--name", "x", "--tags", "Không Hợp Lệ"]],
    [["--name", "x", "--tag", "bep"]],
    [["--all"]],
  ])("key:create refuses %j", async (args) => {
    expect((await cli("key:create", ...args)).code).toBe(1);
    expect((await query("SELECT 1 FROM api_keys WHERE name='x'")).rows).toEqual([]);
  });

  it("warns about a tag or thread that does not exist yet", async () => {
    const { warnings } = await admin.createKey(database.pool, { name: "typo", all: false, tags: ["beb"], threadIds: ["t1", "t9"] });
    expect(warnings).toHaveLength(2);
  });

  it("adds and removes tags, and warns when a rule would put one back", async () => {
    expect((await cli("tag:add", "--thread", "t2", "--tag", "gia-dinh")).code).toBeUndefined();
    expect(await tagsOf("t2")).toEqual([{ tag: "gia-dinh", source: "manual" }]);
    expect((await cli("tag:add", "--thread", "none", "--tag", "gia-dinh")).code).toBe(1);
    expect((await cli("tag:remove", "--thread", "t2", "--tag", "gia-dinh")).errors).toBe("");
    expect((await cli("tag:remove", "--thread", "t2", "--tag", "gia-dinh")).code).toBe(1);

    await admin.addTag(database.pool, "t1", "bep");
    expect((await cli("tag:remove", "--thread", "t1", "--tag", "bep")).errors).toContain('luật "bếp"');
  });

  it("validates a rule regex on Postgres and applies rules only by adding", async () => {
    for (const regex of ["(", "bep|", ".*"]) expect((await cli("tag:rule:add", "--tag", "nha", "--regex", regex)).code).toBe(1);
    expect((await cli("tag:rule:add", "--tag", "nha", "--regex", "gia đình")).code).toBeUndefined();
    await admin.addTag(database.pool, "t2", "rieng");
    expect((await cli("tag:apply-rules")).out).toBe("Đã thêm 2 nhãn theo tên, 0 nhãn theo thành viên.");
    expect(await tagsOf("t2")).toEqual([{ tag: "nha", source: "rule" }, { tag: "rieng", source: "manual" }]);
    expect(await tagsOf("t1")).toEqual([{ tag: "bep", source: "rule" }]);
    expect((await cli("tag:apply-rules")).out).toBe("Đã thêm 0 nhãn theo tên, 0 nhãn theo thành viên.");
    expect((await cli("tag:list")).out).toContain("luật\tnha\tgia đình");
  });

  describe("membership tag rules", () => {
    const tagged = async (id: string) => (await query("SELECT tag,source FROM thread_tags WHERE thread_id=$1 AND source='membership' ORDER BY tag", [id])).rows;

    beforeAll(async () => {
      await query("INSERT INTO people (uid) VALUES ('d1'),('d2'),('d3'),('d4'),('d5')");
      await query(
        `INSERT INTO threads (id,account_id,type,name) VALUES
           ('g-nang',1,'group','Nắng team'),('g-other',1,'group','Khác'),
           ('d1',1,'user','Một'),('d2',1,'user','Hai'),('d3',1,'user','Ba'),('d4',1,'user','Bốn'),('d5',1,'user','Năm')`,
      );
      await query(
        `INSERT INTO members (thread_id,uid,role,left_at) VALUES
           ('g-nang','d1','member',null),('g-nang','d2','member',now()),('g-nang','d3','member',null),('g-other','d4','member',null)`,
      );
      await admin.addTag(database.pool, "g-nang", "nang-g");
      await admin.addTag(database.pool, "g-other", "khac-g");
    });

    it("adds, lists and removes rules, creating tags and refusing duplicates", async () => {
      expect((await cli("tag:member-rule:add", "--group-tag", "nang-g", "--dm-tag", "nang-dm")).code).toBeUndefined();
      expect((await query("SELECT 1 FROM tags WHERE name='nang-dm'")).rows).toHaveLength(1);
      const duplicate = await cli("tag:member-rule:add", "--group-tag", "nang-g", "--dm-tag", "nang-dm");
      expect(duplicate.code).toBe(1);
      expect(duplicate.errors).toContain("Đã có luật");
      expect((await cli("tag:member-rule:add", "--group-tag", "Sai Nhãn", "--dm-tag", "x")).code).toBe(1);
      expect((await cli("tag:member-rule:add", "--group-tag", "nang-g")).code).toBe(1);
      await cli("tag:member-rule:add", "--group-tag", "khac-g", "--dm-tag", "khac-dm");
      expect((await cli("tag:member-rule:list")).out).toBe("nang-g\tnang-dm\nkhac-g\tkhac-dm");
      expect((await cli("tag:list")).out).toContain("luật thành viên\tnang-g\tnang-dm");
      expect((await cli("tag:member-rule:remove", "--group-tag", "khac-g", "--dm-tag", "khac-dm")).code).toBeUndefined();
      expect((await cli("tag:member-rule:remove", "--group-tag", "khac-g", "--dm-tag", "khac-dm")).code).toBe(1);
      expect((await cli("tag:member-rule:list")).out).toBe("nang-g\tnang-dm");
    });

    it("tags only the private chats of current members, never groups, and never twice", async () => {
      expect(await admin.applyMembershipRules(database.pool)).toBe(2);
      expect(await tagged("d1")).toEqual([{ tag: "nang-dm", source: "membership" }]);
      expect(await tagged("d3")).toEqual([{ tag: "nang-dm", source: "membership" }]);
      expect(await tagged("d2")).toEqual([]); // đã rời group
      expect(await tagged("d4")).toEqual([]); // ở group khác
      expect(await tagged("d5")).toEqual([]); // không ở group nào
      expect(await tagged("g-nang")).toEqual([]);
      expect(await admin.applyMembershipRules(database.pool)).toBe(0);
      expect((await query("SELECT count(*)::int AS n FROM thread_tags WHERE tag='nang-dm'")).rows[0].n).toBe(2);
    });

    it("keeps a manual tag as is and does not remove the tag when the person leaves later", async () => {
      await admin.addTag(database.pool, "d5", "nang-dm");
      await query("INSERT INTO members (thread_id,uid,role) VALUES ('g-nang','d5','member')");
      expect(await admin.applyMembershipRules(database.pool)).toBe(0);
      expect((await query("SELECT source FROM thread_tags WHERE thread_id='d5' AND tag='nang-dm'")).rows).toEqual([{ source: "manual" }]);
      await query("UPDATE members SET left_at=now() WHERE thread_id='g-nang' AND uid='d1'");
      await admin.applyMembershipRules(database.pool);
      expect(await tagged("d1")).toHaveLength(1);
    });

    it("does not apply an inactive rule", async () => {
      await query("INSERT INTO members (thread_id,uid,role) VALUES ('g-nang','d4','member')");
      await query("UPDATE membership_tag_rules SET active=false");
      expect(await admin.applyMembershipRules(database.pool)).toBe(0);
      expect(await tagged("d4")).toEqual([]);
      await query("UPDATE membership_tag_rules SET active=true");
    });

    it("with a thread id only touches that thread, and tag:apply-rules reports both counts", async () => {
      await query("INSERT INTO members (thread_id,uid,role) VALUES ('g-nang','d2','member') ON CONFLICT (thread_id,uid) DO UPDATE SET left_at=null");
      expect(await admin.applyMembershipRules(database.pool, "d9")).toBe(0);
      expect(await admin.applyMembershipRules(database.pool, "d2")).toBe(1);
      expect(await tagged("d2")).toHaveLength(1);
      expect(await tagged("d4")).toEqual([]);
      expect((await cli("tag:apply-rules")).out).toBe("Đã thêm 0 nhãn theo tên, 1 nhãn theo thành viên.");
      expect(await tagged("d4")).toHaveLength(1);
    });
  });

  it("adds an alias only for a known person", async () => {
    expect((await cli("alias:add", "--uid", "u1", "--alias", "Anh Đức", "--note", "chủ quán")).code).toBeUndefined();
    expect((await cli("alias:add", "--uid", "u9", "--alias", "x")).code).toBe(1);
    await expect(query("SELECT uid,alias,note FROM people_aliases")).resolves.toMatchObject({ rows: [{ uid: "u1", alias: "Anh Đức", note: "chủ quán" }] });
  });
});
