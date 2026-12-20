import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);

type TaskRow = {
  id: string; thread_id: string | null; thread_name: string | null; source: string; kind: string; text: string; due_date: string | null;
  event_start: string | null; event_end: string | null; status: string; snooze_until: string | null; done_by: string | null;
  calendar_event_id: string | null; created_at: string; updated_at: string; closed_at: string | null;
};
type TaskPage = { data: TaskRow[]; next_cursor: string | null };
type Created = { data: { id: string; created: boolean }[] };

describe.skipIf(!testDatabaseUrl)("API v1 tasks", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  // bep: nhãn bep + quyền tasks; all: mọi thread + quyền tasks; plain: mọi thread nhưng KHÔNG có quyền tasks.
  // readonly: mọi thread, chỉ quyền đọc việc (--tasks-read).
  const keys: Record<"bep" | "all" | "plain" | "readonly", string> = { bep: "", all: "", plain: "", readonly: "" };

  const query = <Row extends object>(sql: string, params?: unknown[]) => database.pool.query<Row>(sql, params);
  const call = (method: "GET" | "POST" | "PATCH", url: string, key: string, payload?: object) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const post = (items: object[], key: string = keys.all) => call("POST", "/v1/tasks", key, { items });
  const patch = (id: string, body: object, key: string = keys.all) => call("PATCH", `/v1/tasks/${id}`, key, body);
  const list = async (url: string, key: string = keys.all) => (await call("GET", url, key)).json<TaskPage>();
  const item = (thread_id: string, fingerprint: string, extra: object = {}) => ({ thread_id, kind: "task", text: `Việc ${fingerprint}`, fingerprint, ...extra });
  const count = async () => Number((await query<{ n: string }>("SELECT count(*) AS n FROM tasks")).rows[0]?.n);
  const logged = async (method: string, path: string, status: number) => vi.waitFor(async () => {
    const result = await query<{ key_id: string | null; rows_returned: number | null }>("SELECT * FROM access_log WHERE method=$1 AND path=$2 AND status=$3", [method, path, status]);
    expect(result.rows.length).toBeGreaterThan(0);
    return result.rows;
  });

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "tasks_api");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    await query("INSERT INTO tags (name) VALUES ('bep'),('nang'),('gia-dinh')");
    for (const [id, name, tag] of [["g-bep", "Bếp Đối tác", "bep"], ["g-bep2", "Bếp Khác", "bep"], ["g-nang", "Nắng Event", "nang"], ["g-family", "Gia đình", "gia-dinh"]]) {
      await query("INSERT INTO threads (id,account_id,type,name) VALUES ($1,1,'group',$2)", [id, name]);
      await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
    }
    keys.bep = (await createKey(database.pool, { name: "bep", all: false, tags: ["bep"], threadIds: [], canWriteTasks: true })).key;
    keys.all = (await createKey(database.pool, { name: "minh", all: true, tags: [], threadIds: [], canWriteTasks: true })).key;
    keys.plain = (await createKey(database.pool, { name: "reader", all: true, tags: [], threadIds: [] })).key;
    keys.readonly = (await createKey(database.pool, { name: "weekly", all: true, tags: [], threadIds: [], canReadTasks: true })).key;
    server = buildServer({ pool: database.pool, encryptionKey, listenerStatus: () => "connected" });
    await server.ready();
  });

  beforeEach(async () => {
    await query("TRUNCATE tasks, access_log RESTART IDENTITY");
  });

  afterAll(async () => {
    await server?.close();
    await database?.drop();
  });

  it("applies 0005 on a fresh database: tasks columns, constraints, and a key default of no tasks permission", async () => {
    const columns = await query<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name='tasks' ORDER BY ordinal_position");
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "id", "thread_id", "kind", "text", "due_date", "event_start", "event_end", "status", "snooze_until", "done_by",
      "calendar_event_id", "fingerprint", "created_at", "updated_at", "closed_at", "source",
    ]);
    expect((await query<{ column_default: string }>("SELECT column_default FROM information_schema.columns WHERE table_name='api_keys' AND column_name='can_write_tasks'")).rows[0]?.column_default).toBe("false");
    const insert = (columns: string, values: unknown[]) => query(`INSERT INTO tasks (thread_id,kind,text,fingerprint${columns}) VALUES ('g-bep',$1,$2,$3${values.slice(3).map((_, index) => `,$${index + 4}`).join("")})`, values);
    await expect(insert("", ["other", "x", "f"])).rejects.toMatchObject({ code: "23514" });
    await expect(insert("", ["task", "", "f"])).rejects.toMatchObject({ code: "23514" });
    await expect(insert("", ["task", "a".repeat(201), "f"])).rejects.toMatchObject({ code: "23514" });
    await expect(insert("", ["event", "x", "f"])).rejects.toMatchObject({ code: "23514" });
    await expect(insert(",status", ["task", "x", "f", "lạ"])).rejects.toMatchObject({ code: "23514" });
    await expect(insert(",status", ["task", "x", "f", "snoozed"])).rejects.toMatchObject({ code: "23514" });
    await expect(insert(",done_by", ["task", "x", "f", "robot"])).rejects.toMatchObject({ code: "23514" });
    await expect(insert(",event_start,event_end", ["event", "x", "f", "2026-12-18T02:00:00Z", "2026-12-18T01:00:00Z"])).rejects.toMatchObject({ code: "23514" });
    await insert("", ["task", "x", "f"]);
    await expect(insert("", ["task", "y", "f"])).rejects.toMatchObject({ code: "23505" });
  });

  it("answers 403 on all three routes to a key without the tasks permission, even for a malformed request", async () => {
    await post([item("g-bep", "seed")]);
    for (const [method, url, payload] of [
      ["GET", "/v1/tasks", undefined], ["POST", "/v1/tasks", { items: [item("g-bep", "a")] }], ["PATCH", "/v1/tasks/1", { status: "done" }],
      ["POST", "/v1/tasks", { nonsense: true }], ["PATCH", "/v1/tasks/1", {}], ["GET", "/v1/tasks?limit=9999", undefined],
    ] as const) {
      const response = await call(method, url, keys.plain, payload);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(response.json()).toEqual({ error: { code: "forbidden", message: "This key cannot use tasks" } });
    }
    expect(await count()).toBe(1);
    const rows = await logged("PATCH", "/v1/tasks/1", 403);
    expect(rows[0]?.key_id).not.toBeNull();
    expect((await query<{ status: string }>("SELECT status FROM tasks")).rows).toEqual([{ status: "open" }]);
  });

  it("lets a read-only tasks key list tasks (manual ones too) but answers 403 on POST and PATCH", async () => {
    const [{ id } = { id: "" }] = (await post([item("g-bep", "ro"), { source: "manual", kind: "task", text: "Tự thêm", fingerprint: "ro-m" }])).json<Created>().data;
    const listed = await call("GET", "/v1/tasks", keys.readonly);
    expect(listed.statusCode).toBe(200);
    expect(listed.json<TaskPage>().data.map((task) => task.source).sort()).toEqual(["manual", "zalo"]);
    for (const [method, url, payload] of [
      ["POST", "/v1/tasks", { items: [item("g-bep", "ro2")] }], ["PATCH", `/v1/tasks/${id}`, { status: "done" }],
    ] as const) {
      const response = await call(method, url, keys.readonly, payload);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(await count()).toBe(2);
    expect((await query<{ status: string }>("SELECT status FROM tasks WHERE id=$1", [id])).rows).toEqual([{ status: "open" }]);
  });

  it("defaults both 0007 permissions to false", async () => {
    const defaults = await query<{ column_name: string; column_default: string; is_nullable: string }>(
      "SELECT column_name, column_default, is_nullable FROM information_schema.columns WHERE table_name='api_keys' AND column_name IN ('can_read_tasks','can_draft') ORDER BY column_name",
    );
    expect(defaults.rows).toEqual([
      { column_name: "can_draft", column_default: "false", is_nullable: "NO" },
      { column_name: "can_read_tasks", column_default: "false", is_nullable: "NO" },
    ]);
  });

  it("answers 401 without a key before it looks at the permission", async () => {
    const response = await server.inject({ method: "POST", url: "/v1/tasks", payload: { items: [item("g-bep", "a")] } });
    expect(response.statusCode).toBe(401);
  });

  it("creates a batch in input order and returns the existing id for a repeated fingerprint", async () => {
    const first = (await post([item("g-bep", "a"), item("g-nang", "b", { due_date: "2026-12-20" })])).json<Created>();
    expect(first.data.map((row) => row.created)).toEqual([true, true]);
    const again = await post([item("g-nang", "b"), item("g-bep", "c"), item("g-bep", "a"), item("g-bep", "c")]);
    expect(again.statusCode).toBe(200);
    const ids = first.data.map((row) => row.id);
    expect(again.json<Created>().data).toEqual([
      { id: ids[1], created: false }, { id: expect.any(String), created: true }, { id: ids[0], created: false }, { id: expect.any(String), created: false },
    ]);
    expect(await count()).toBe(3);
    // Cùng fingerprint ở thread khác là việc khác.
    expect((await post([item("g-bep2", "a")])).json<Created>().data[0]?.created).toBe(true);
    const stored = (await list("/v1/tasks?tag=nang")).data[0];
    expect(stored).toMatchObject({ thread_id: "g-nang", thread_name: "Nắng Event", kind: "task", text: "Việc b", due_date: "2026-12-20", event_start: null, status: "open", done_by: null, closed_at: null, snooze_until: null, calendar_event_id: null });
    await logged("POST", "/v1/tasks", 200);
  });

  it("answers 404 for the whole batch when one thread is out of scope or missing, and writes nothing", async () => {
    for (const items of [[item("g-bep", "ok"), item("g-family", "no")], [item("g-bep", "ok"), item("g-none", "no")], [item("g-family", "no")]]) {
      const response = await post(items, keys.bep);
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
    }
    expect(await count()).toBe(0);
    expect((await post([item("g-bep", "ok"), item("g-bep2", "ok2")], keys.bep)).statusCode).toBe(200);
    await logged("POST", "/v1/tasks", 404);
  });

  it("rolls the whole batch back when a row is rejected by the database", async () => {
    // NUL: qua được JSON Schema nhưng Postgres từ chối ở dòng thứ hai.
    const response = await post([item("g-bep", "a"), item("g-bep", "b", { text: "x\u0000y" })]);
    expect(response.statusCode).toBe(400);
    expect(await count()).toBe(0);
  });

  it.each<[string, object[]]>([
    ["text too long", [{ thread_id: "g-bep", kind: "task", text: "a".repeat(201), fingerprint: "f" }]],
    ["empty text", [{ thread_id: "g-bep", kind: "task", text: "", fingerprint: "f" }]],
    ["blank text", [{ thread_id: "g-bep", kind: "task", text: "   ", fingerprint: "f" }]],
    ["fingerprint too long", [{ thread_id: "g-bep", kind: "task", text: "x", fingerprint: "f".repeat(201) }]],
    ["missing fingerprint", [{ thread_id: "g-bep", kind: "task", text: "x" }]],
    ["unknown kind", [{ thread_id: "g-bep", kind: "meeting", text: "x", fingerprint: "f" }]],
    ["unknown field", [{ thread_id: "g-bep", kind: "task", text: "x", fingerprint: "f", status: "done" }]],
    ["event without event_start", [{ thread_id: "g-bep", kind: "event", text: "x", fingerprint: "f" }]],
    ["event_end before event_start", [{ thread_id: "g-bep", kind: "event", text: "x", fingerprint: "f", event_start: "2026-12-18T02:00:00Z", event_end: "2026-12-18T01:59:59Z" }]],
    ["event fields on a task", [{ thread_id: "g-bep", kind: "task", text: "x", fingerprint: "f", event_start: "2026-12-18T02:00:00Z" }]],
    ["bad due_date", [{ thread_id: "g-bep", kind: "task", text: "x", fingerprint: "f", due_date: "2026-02-30" }]],
    ["bad event_start", [{ thread_id: "g-bep", kind: "event", text: "x", fingerprint: "f", event_start: "mai 9h" }]],
    ["no items", []],
    ["101 items", Array.from({ length: 101 }, (_, index) => ({ thread_id: "g-bep", kind: "task", text: "x", fingerprint: `f${index}` }))],
  ])("answers 400 and writes nothing for %s", async (_name, items) => {
    const response = await post(items);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty("error.code", "invalid_request");
    expect(await count()).toBe(0);
  });

  it("answers 400 for a body that is not {items} or has extra properties", async () => {
    for (const payload of [{}, { items: [item("g-bep", "a")], extra: 1 }, { items: "x" }]) {
      expect((await call("POST", "/v1/tasks", keys.all, payload)).statusCode).toBe(400);
    }
  });

  it("accepts an event with and without an end, and 100 items", async () => {
    const ok = await post([
      { thread_id: "g-nang", kind: "event", text: "Khảo sát", fingerprint: "e1", event_start: "2026-12-18T02:00:00Z", event_end: "2026-12-18T03:00:00Z" },
      { thread_id: "g-nang", kind: "event", text: "Họp", fingerprint: "e2", event_start: "2026-12-18T02:00:00Z", event_end: "2026-12-18T02:00:00Z" },
      { thread_id: "g-nang", kind: "event", text: "Gặp", fingerprint: "e3", event_start: "2026-12-18T09:00:00+07:00" },
    ]);
    expect(ok.statusCode).toBe(200);
    const events = (await list("/v1/tasks?kind=event")).data;
    expect(events.map((task) => [task.event_start, task.event_end])).toEqual([
      ["2026-12-18T02:00:00.000Z", "2026-12-18T03:00:00.000Z"], ["2026-12-18T02:00:00.000Z", "2026-12-18T02:00:00.000Z"], ["2026-12-18T02:00:00.000Z", null],
    ]);
    const batch = await post(Array.from({ length: 100 }, (_, index) => item("g-bep", `bulk-${index}`)));
    expect(batch.statusCode).toBe(200);
    expect(await count()).toBe(103);
  });

  it("changes state with PATCH and keeps closed_at consistent", async () => {
    const [{ id = "" } = {}] = (await post([item("g-bep", "a")])).json<Created>().data;
    const done = await patch(id, { status: "done", done_by: "panda" });
    expect(done.statusCode).toBe(200);
    const closed = done.json<TaskRow>();
    expect(closed).toMatchObject({ id, status: "done", done_by: "panda", thread_name: "Bếp Đối tác" });
    expect(closed.closed_at).not.toBeNull();
    expect(Date.parse(closed.updated_at)).toBeGreaterThanOrEqual(Date.parse(closed.created_at));

    // done -> dismissed giữ giờ đóng đầu tiên.
    expect((await patch(id, { status: "dismissed" })).json<TaskRow>().closed_at).toBe(closed.closed_at);
    // Mở lại: closed_at và done_by về null.
    expect((await patch(id, { status: "open" })).json<TaskRow>()).toMatchObject({ status: "open", closed_at: null, done_by: null });
    // Hoãn: cần snooze_until, ngày không bị lệch múi giờ.
    expect((await patch(id, { status: "snoozed", snooze_until: "2026-12-20" })).json<TaskRow>()).toMatchObject({ status: "snoozed", snooze_until: "2026-12-20", closed_at: null });
    // Dời hạn hoãn khi đang snoozed không cần gửi lại status.
    expect((await patch(id, { snooze_until: "2026-12-25" })).json<TaskRow>()).toMatchObject({ status: "snoozed", snooze_until: "2026-12-25" });
    // Đóng một việc đang hoãn.
    expect((await patch(id, { status: "done", done_by: "auto" })).json<TaskRow>()).toMatchObject({ status: "done", done_by: "auto", snooze_until: null });
    expect((await query<{ closed_at: Date | null }>("SELECT closed_at FROM tasks")).rows[0]?.closed_at).not.toBeNull();
    // calendar_event_id đi riêng, không đổi trạng thái.
    expect((await patch(id, { calendar_event_id: "abc123" })).json<TaskRow>()).toMatchObject({ status: "done", calendar_event_id: "abc123" });
    await logged("PATCH", `/v1/tasks/${id}`, 200);
    // done_by chỉ hợp lệ với việc done; mở lại thì done_by về null.
    expect((await patch(id, { status: "open", done_by: "panda" })).statusCode).toBe(400);
    expect((await patch(id, { status: "open" })).json<TaskRow>()).toMatchObject({ status: "open", done_by: null });
    expect((await patch(id, { done_by: "panda" })).statusCode).toBe(400);
  });

  it("answers 400 to PATCH with an unknown status, a snoozed without snooze_until, or a stray snooze_until", async () => {
    const [{ id = "" } = {}] = (await post([item("g-bep", "a")])).json<Created>().data;
    for (const body of [
      { status: "paused" }, { status: "snoozed" }, { snooze_until: "2026-12-20" }, { status: "done", snooze_until: "2026-12-20" },
      { status: "snoozed", snooze_until: "ngày mai" }, { done_by: "robot" }, { calendar_event_id: "" }, {}, { text: "đổi chữ" }, { status: "open", extra: 1 },
    ]) {
      const response = await patch(id, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await query<{ status: string; updated_at: Date; created_at: Date }>("SELECT status,updated_at,created_at FROM tasks")).rows[0]).toMatchObject({ status: "open" });
  });

  it("answers 404 to PATCH for a task out of scope, missing, or with a malformed id, identically", async () => {
    const [{ id = "" } = {}] = (await post([item("g-family", "a")])).json<Created>().data;
    const bodies = await Promise.all([id, "999999", "abc", "1".repeat(30)].map(async (target) => {
      const response = await patch(target, { status: "done" }, keys.bep);
      expect(response.statusCode, target).toBe(404);
      return response.body;
    }));
    expect(new Set(bodies).size).toBe(1);
    expect((await query<{ status: string }>("SELECT status FROM tasks")).rows).toEqual([{ status: "open" }]);
    expect((await patch(id, { status: "done" })).statusCode).toBe(200);
    await logged("PATCH", `/v1/tasks/${id}`, 404);
  });

  it("lists only tasks of threads in scope, filtered by status, tag and kind", async () => {
    await post([
      item("g-bep", "a"), item("g-bep2", "b"), item("g-nang", "c"), item("g-family", "d"),
      { thread_id: "g-nang", kind: "event", text: "Họp", fingerprint: "e", event_start: "2026-12-18T02:00:00Z" },
    ]);
    const texts = async (url: string, key?: string) => (await list(url, key)).data.map((task) => task.text);
    expect(await texts("/v1/tasks", keys.bep)).toEqual(["Việc a", "Việc b"]);
    expect(await texts("/v1/tasks")).toEqual(["Việc a", "Việc b", "Việc c", "Việc d", "Họp"]);
    expect(await texts("/v1/tasks?tag=nang")).toEqual(["Việc c", "Họp"]);
    expect(await texts("/v1/tasks?tag=nang", keys.bep)).toEqual([]);
    expect(await texts("/v1/tasks?tag=nope")).toEqual([]);
    expect(await texts("/v1/tasks?kind=event")).toEqual(["Họp"]);
    expect(await texts("/v1/tasks?kind=task&tag=bep")).toEqual(["Việc a", "Việc b"]);

    const first = (await list("/v1/tasks")).data[0];
    await patch(first?.id ?? "", { status: "done" });
    expect(await texts("/v1/tasks?status=open")).toEqual(["Việc b", "Việc c", "Việc d", "Họp"]);
    expect(await texts("/v1/tasks?status=done")).toEqual(["Việc a"]);
    expect(await texts("/v1/tasks?status=snoozed")).toEqual([]);
    expect(Object.keys(first ?? {}).sort()).toEqual(["calendar_event_id", "closed_at", "created_at", "done_by", "due_date", "event_end", "event_start", "id", "kind", "snooze_until", "source", "status", "text", "thread_id", "thread_name", "updated_at"]);
    const rows = await logged("GET", "/v1/tasks", 200);
    expect(rows.some((row) => row.rows_returned === 2)).toBe(true);
  });

  it("pages through tasks without gaps or duplicates, capped at 500 per page", async () => {
    await post(Array.from({ length: 12 }, (_, index) => item(index % 2 ? "g-bep" : "g-bep2", `p${index}`)));
    const seen: string[] = [];
    let cursor = "";
    for (let pages = 0; pages < 20; pages += 1) {
      const page = await list(`/v1/tasks?limit=5${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.data.map((task) => task.text));
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(Array.from({ length: 12 }, (_, index) => `Việc p${index}`));
    expect((await call("GET", "/v1/tasks?limit=501", keys.all)).statusCode).toBe(400);
    expect((await call("GET", "/v1/tasks?cursor=abc", keys.all)).json()).toHaveProperty("error.code", "invalid_cursor");
    for (const url of ["/v1/tasks?status=lạ", "/v1/tasks?kind=x", "/v1/tasks?limit=0", "/v1/tasks?thread=g-bep"]) {
      expect((await call("GET", url, keys.all)).statusCode, url).toBe(400);
    }
  });

  describe("manual tasks (0006)", () => {
    const manual = (fingerprint: string, extra: object = {}) => ({ source: "manual", kind: "task", text: `Việc tay ${fingerprint}`, fingerprint, ...extra });

    it("applies 0006: nullable thread_id, source default zalo, and the source/thread check", async () => {
      const column = await query<{ is_nullable: string }>("SELECT is_nullable FROM information_schema.columns WHERE table_name='tasks' AND column_name='thread_id'");
      expect(column.rows[0]?.is_nullable).toBe("YES");
      expect((await query<{ column_default: string }>("SELECT column_default FROM information_schema.columns WHERE table_name='tasks' AND column_name='source'")).rows[0]?.column_default).toBe("'zalo'::text");
      // source và thread_id phải khớp nhau, và source chỉ nhận zalo | manual.
      await expect(query("INSERT INTO tasks (thread_id,source,kind,text,fingerprint) VALUES (NULL,'zalo','task','x','m1')")).rejects.toMatchObject({ code: "23514" });
      await expect(query("INSERT INTO tasks (thread_id,source,kind,text,fingerprint) VALUES ('g-bep','manual','task','x','m1')")).rejects.toMatchObject({ code: "23514" });
      await expect(query("INSERT INTO tasks (thread_id,source,kind,text,fingerprint) VALUES (NULL,'khác','task','x','m1')")).rejects.toMatchObject({ code: "23514" });
      await query("INSERT INTO tasks (thread_id,source,kind,text,fingerprint) VALUES (NULL,'manual','task','x','m1')");
      // Unique một phần: NULL không làm UNIQUE (thread_id, fingerprint) chặn được, nên cần index riêng.
      await expect(query("INSERT INTO tasks (thread_id,source,kind,text,fingerprint) VALUES (NULL,'manual','task','y','m1')")).rejects.toMatchObject({ code: "23505" });
      // Cùng fingerprint giữa việc manual và việc của thread là hai việc khác nhau.
      await query("INSERT INTO tasks (thread_id,kind,text,fingerprint) VALUES ('g-bep','task','z','m1')");
      expect((await query<{ source: string }>("SELECT source FROM tasks WHERE thread_id='g-bep'")).rows).toEqual([{ source: "zalo" }]);
    });

    it("creates a manual task without a thread and returns it with null thread fields", async () => {
      const response = await post([manual("m1", { due_date: "2026-12-20" })]);
      expect(response.statusCode).toBe(200);
      expect(response.json<Created>().data).toEqual([{ id: expect.any(String), created: true }]);
      const stored = (await list("/v1/tasks")).data[0];
      expect(stored).toMatchObject({ thread_id: null, thread_name: null, source: "manual", kind: "task", text: "Việc tay m1", due_date: "2026-12-20", status: "open" });
      // Việc của thread vẫn mang source zalo.
      await post([item("g-bep", "z1"), item("g-bep", "z2", { source: "zalo" })]);
      expect((await list("/v1/tasks?source=zalo")).data.map((task) => task.source)).toEqual(["zalo", "zalo"]);
    });

    it("answers 400 for a manual task with a thread_id, and for a zalo task without one, and writes nothing", async () => {
      for (const items of [
        [manual("m1", { thread_id: "g-bep" })],
        [{ kind: "task", text: "x", fingerprint: "f" }],
        [{ source: "zalo", kind: "task", text: "x", fingerprint: "f" }],
        [manual("ok"), { source: "zalo", kind: "task", text: "x", fingerprint: "f" }],
        [{ ...manual("m2"), source: "robot" }],
      ]) {
        const response = await post(items);
        expect(response.statusCode, JSON.stringify(items)).toBe(400);
        expect(response.json()).toHaveProperty("error.code", "invalid_request");
      }
      expect(await count()).toBe(0);
    });

    it("keeps a repeated manual fingerprint as created=false with the same id, in one batch and across calls", async () => {
      const first = (await post([manual("m1")])).json<Created>().data[0];
      expect(first?.created).toBe(true);
      const again = (await post([manual("m1"), manual("m2"), manual("m2")])).json<Created>().data;
      expect(again).toEqual([{ id: first?.id, created: false }, { id: expect.any(String), created: true }, { id: expect.any(String), created: false }]);
      expect(again[2]?.id).toBe(again[1]?.id);
      expect(await count()).toBe(2);
      // Cùng fingerprint ở một thread vẫn là việc khác, không đụng việc manual.
      const zalo = (await post([item("g-bep", "m1")])).json<Created>().data[0];
      expect(zalo).toMatchObject({ created: true });
      expect(zalo?.id).not.toBe(first?.id);
    });

    it("writes a mixed batch atomically: a thread out of scope rolls the manual task back too", async () => {
      expect((await post([manual("m1"), item("g-family", "no")], keys.bep)).statusCode).toBe(404);
      expect(await count()).toBe(0);
      expect((await post([manual("m1"), item("g-bep", "ok")], keys.bep)).statusCode).toBe(200);
      expect(await count()).toBe(2);
    });

    it("shows manual tasks to every key with the tasks permission, including a tag-scoped one", async () => {
      await post([manual("m1"), item("g-bep", "a"), item("g-family", "b")]);
      const texts = async (url: string, key?: string) => (await list(url, key)).data.map((task) => task.text);
      expect(await texts("/v1/tasks")).toEqual(["Việc tay m1", "Việc a", "Việc b"]);
      expect(await texts("/v1/tasks", keys.bep)).toEqual(["Việc tay m1", "Việc a"]);
      expect(await texts("/v1/tasks?status=open", keys.bep)).toEqual(["Việc tay m1", "Việc a"]);
    });

    it("excludes manual tasks from the tag filter, and source filters by origin", async () => {
      await post([manual("m1"), item("g-bep", "a"), item("g-nang", "c")]);
      const texts = async (url: string, key?: string) => (await list(url, key)).data.map((task) => task.text);
      expect(await texts("/v1/tasks?tag=bep")).toEqual(["Việc a"]);
      expect(await texts("/v1/tasks?tag=bep", keys.bep)).toEqual(["Việc a"]);
      expect(await texts("/v1/tasks?tag=nang")).toEqual(["Việc c"]);
      expect(await texts("/v1/tasks?tag=nope")).toEqual([]);
      expect(await texts("/v1/tasks?source=manual")).toEqual(["Việc tay m1"]);
      expect(await texts("/v1/tasks?source=manual", keys.bep)).toEqual(["Việc tay m1"]);
      expect(await texts("/v1/tasks?source=zalo")).toEqual(["Việc a", "Việc c"]);
      expect(await texts("/v1/tasks?source=manual&tag=bep")).toEqual([]);
      expect((await call("GET", "/v1/tasks?source=khac", keys.all)).statusCode).toBe(400);
    });

    it("pages through manual and zalo tasks together", async () => {
      await post([manual("m1"), item("g-bep", "a"), manual("m2"), item("g-bep", "b"), manual("m3")]);
      const seen: string[] = [];
      let cursor = "";
      for (let pages = 0; pages < 10; pages += 1) {
        const page = await list(`/v1/tasks?limit=2${cursor ? `&cursor=${cursor}` : ""}`, keys.bep);
        seen.push(...page.data.map((task) => task.text));
        if (!page.next_cursor) break;
        cursor = page.next_cursor;
      }
      expect(seen).toEqual(["Việc tay m1", "Việc a", "Việc tay m2", "Việc b", "Việc tay m3"]);
    });

    it("lets PATCH reach a manual task with a tag-scoped key, and answers 403 without the permission", async () => {
      const [{ id = "" } = {}] = (await post([manual("m1")])).json<Created>().data;
      const done = await patch(id, { status: "done", done_by: "panda" }, keys.bep);
      expect(done.statusCode).toBe(200);
      expect(done.json<TaskRow>()).toMatchObject({ id, status: "done", done_by: "panda", thread_id: null, thread_name: null, source: "manual" });
      expect((await patch(id, { status: "snoozed", snooze_until: "2026-12-22" })).json<TaskRow>()).toMatchObject({ status: "snoozed", snooze_until: "2026-12-22", closed_at: null });
      expect((await patch(id, { calendar_event_id: "evt" })).json<TaskRow>()).toMatchObject({ calendar_event_id: "evt", source: "manual" });
      const denied = await patch(id, { status: "open" }, keys.plain);
      expect(denied.statusCode).toBe(403);
      expect((await call("POST", "/v1/tasks", keys.plain, { items: [manual("m9")] })).statusCode).toBe(403);
      expect((await call("GET", "/v1/tasks?source=manual", keys.plain)).statusCode).toBe(403);
      expect(await count()).toBe(1);
      expect((await query<{ status: string }>("SELECT status FROM tasks")).rows).toEqual([{ status: "snoozed" }]);
    });
  });

  it("does not put task text or queries into access_log", async () => {
    await post([item("g-bep", "a", { text: "bimat-khach-hang" })]);
    await call("GET", "/v1/tasks?tag=bimat", keys.all);
    await vi.waitFor(async () => expect((await query("SELECT 1 FROM access_log")).rows).toHaveLength(2));
    const rows = await query<{ row: string }>("SELECT row_to_json(access_log)::text AS row FROM access_log");
    expect(rows.rows.filter((row) => /bimat|\?/.test(row.row))).toEqual([]);
  });
});
