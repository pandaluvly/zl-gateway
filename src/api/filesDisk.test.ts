// Tệp kèm cất trên đĩa (spec 2026-12-21 §2.2): OUTBOX_FILES_DIR, tải lên thô (PUT), trần 100 MB, mọi đuôi trừ file chạy được,
// luật file của Zalo, dọn file trên đĩa. Client Zalo giả, thư mục tạm riêng cho mỗi lần chạy.
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import { OutboxService } from "../outbox/index.js";
import { createTestDatabase } from "../test/database.js";
import { exe, jpeg, pdf } from "../test/fileFixtures.js";
import { FakeZaloClient } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);
const MB = 1024 * 1024;

type DraftFile = { id: string; kind: string; filename: string; media_type: string; size: number };
type Draft = { id: string; status: string; error: string | null; files: DraftFile[] };

describe.skipIf(!testDatabaseUrl)("API v1 files on disk", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  let dir: string;
  let bot = "";

  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const createDraft = async () => {
    const response = await server.inject({ method: "POST", url: "/v1/outbox", headers: { authorization: `Bearer ${bot}` }, payload: { thread_id: "g1", text: "Gửi anh", source: "llm" } });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Draft>();
  };
  const put = (id: string, filename: string, body: Buffer | string, headers: Record<string, string> = {}) => server.inject({
    method: "PUT", url: `/v1/outbox/${id}/files?filename=${encodeURIComponent(filename)}`,
    headers: { authorization: `Bearer ${bot}`, "content-type": "application/octet-stream", ...headers }, payload: body,
  });
  const base64 = (id: string, filename: string, mediaType: string, bytes: Buffer) => server.inject({
    method: "POST", url: `/v1/outbox/${id}/files`, headers: { authorization: `Bearer ${bot}` },
    payload: { filename, media_type: mediaType, data_base64: bytes.toString("base64") },
  });
  const send = (id: string) => server.inject({ method: "POST", url: `/v1/outbox/${id}/send`, headers: { authorization: `Bearer ${bot}` }, payload: { confirm: true } });
  const onDisk = async () => (await readdir(dir)).sort();

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "files_disk");
    dir = await mkdtemp(join(tmpdir(), "zg-outbox-"));
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('g1',1,'group','g1')");
    bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canDraft: true })).key;
    server = buildServer({ pool: database.pool, encryptionKey, listenerStatus: () => "connected", zaloClient: () => client, outboxFilesDir: dir });
    await server.ready();
  });

  beforeEach(async () => {
    await query("TRUNCATE outbox, outbox_files, api_events, messages RESTART IDENTITY");
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('m1','g1','u-khach',now() - interval '1 hour','hỏi','{}')");
    for (const name of await readdir(dir)) await rm(join(dir, name), { force: true });
    client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    vi.stubEnv("SEND_MODE", "approve");
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  afterAll(async () => {
    await server?.close();
    await database?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("uploads raw bytes of any extension to disk, keeps only metadata in the database, and sends them", async () => {
    const draft = await createDraft();
    const ex5 = Buffer.concat([Buffer.from("EX5\0"), Buffer.alloc(3 * MB, 1)]);
    const video = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(2 * MB, 2)]);
    const first = await put(draft.id, "Robot giao dịch.ex5", ex5);
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json()).toMatchObject({ kind: "file", filename: "Robot giao dịch.ex5", media_type: "application/octet-stream", size: ex5.length });
    const second = await put(draft.id, "clip.mp4", video, { "content-type": "video/mp4" });
    expect(second.json()).toMatchObject({ kind: "file", media_type: "video/mp4" });

    const rows = (await query("SELECT id::text AS id, on_disk, data IS NULL AS no_data, sha256 FROM outbox_files ORDER BY id")).rows;
    expect(rows.map((row) => [row.on_disk, row.no_data])).toEqual([[true, true], [true, true]]);
    expect(await onDisk()).toEqual(rows.map((row) => row.id).sort());
    expect((await readFile(join(dir, rows[0].id))).equals(ex5)).toBe(true);

    const response = await send(draft.id);
    expect(response.statusCode, response.body).toBe(200);
    expect(client.sent[0]?.attachments?.map((file) => [file.filename, file.data.length])).toEqual([["Robot giao dịch.ex5", ex5.length], ["clip.mp4", video.length]]);
  });

  it("accepts files up to 100 MB per draft, and refuses past that before reading the body", async () => {
    const draft = await createDraft();
    expect((await put(draft.id, "a.bin", Buffer.alloc(60 * MB, 3))).statusCode).toBe(201);
    const total = await put(draft.id, "b.bin", Buffer.alloc(41 * MB, 3));
    expect(total.statusCode).toBe(413);
    expect(total.json()).toMatchObject({ error: { code: "draft_too_large", message: expect.stringContaining("100 MB") } });
    const declaredTooBig = await server.inject({
      method: "PUT", url: `/v1/outbox/${draft.id}/files?filename=c.bin`,
      headers: { authorization: `Bearer ${bot}`, "content-type": "application/octet-stream", "content-length": String(100 * MB + 1) }, payload: "x",
    });
    expect(declaredTooBig.statusCode).toBe(413);
    // Không còn file tạm nào sót lại.
    expect((await onDisk()).filter((name) => name.startsWith("upload-"))).toEqual([]);
  });

  it("refuses programs whatever their extension, and Zalo's restricted extensions", async () => {
    const draft = await createDraft();
    for (const [filename, body] of [["setup.exe", exe()], ["robot.ex5", exe()], ["chay.bin", Buffer.from("#!/bin/sh\necho")], ["trang.html", Buffer.from("<html>")]] as const) {
      const response = await put(draft.id, filename, body);
      expect(response.statusCode, filename).toBe(415);
    }
    client.rules = { restrictedExts: ["xyz"], maxFileBytes: 2 * MB };
    expect((await put(draft.id, "a.xyz", Buffer.from("abc"))).statusCode).toBe(415);
    const overZalo = await put(draft.id, "a.bin", Buffer.alloc(3 * MB));
    expect(overZalo.statusCode).toBe(413);
    expect(overZalo.json()).toMatchObject({ error: { message: expect.stringContaining("Zalo") } });
    expect((await query("SELECT count(*)::int AS n FROM outbox_files")).rows[0]).toEqual({ n: 0 });
    expect(await onDisk()).toEqual([]);
  });

  it("checks every cap before reading the body: full draft, Zalo's cap, disk quota", async () => {
    const draft = await createDraft();
    for (let i = 0; i < 5; i += 1) expect((await put(draft.id, `f${i}.bin`, "x")).statusCode).toBe(201);
    const full = await put(draft.id, "f5.bin", "x");
    expect(full.statusCode).toBe(409);
    expect(full.json()).toMatchObject({ error: { code: "too_many_files" } });
    expect(full.headers.connection).toBe("close");

    const other = await createDraft();
    // Giả các nháp khác đã chiếm gần hết hạn ngạch 5 GB.
    for (let i = 0; i < 3; i += 1) {
      await query(`INSERT INTO outbox_files (outbox_id,kind,filename,media_type,size,sha256,on_disk) VALUES ($1,'file','x.bin','application/octet-stream',$2,$3,true)`,
        [draft.id, 2_000_000_000, "0".repeat(64)]);
    }
    const quota = await put(other.id, "a.bin", Buffer.alloc(MB));
    expect(quota.statusCode).toBe(507);
    expect(quota.json()).toMatchObject({ error: { code: "storage_full" } });
  });

  it("refuses macro Office files and disk images", async () => {
    const draft = await createDraft();
    for (const name of ["bang.xlsm", "van-ban.docm", "dia.iso", "dia.vhdx"]) expect((await put(draft.id, name, "x")).statusCode, name).toBe(415);
  });

  it("needs Content-Length and a body of exactly that length; checks the name", async () => {
    const draft = await createDraft();
    // Thân dạng luồng: không có Content-Length.
    const missing = await server.inject({ method: "PUT", url: `/v1/outbox/${draft.id}/files?filename=a.bin`, headers: { authorization: `Bearer ${bot}`, "content-type": "application/octet-stream" }, payload: Readable.from([Buffer.from("abc")]) });
    expect(missing.statusCode).toBe(411);
    expect(missing.json()).toMatchObject({ error: { code: "length_required" } });
    expect((await put(draft.id, "../a.bin", "abc")).statusCode).toBe(400);
    // Thân rỗng: inject có thể bỏ Content-Length (411) hay ghi 0 (400); cả hai đều không nhận.
    expect([400, 411]).toContain((await put(draft.id, "a.bin", "")).statusCode);
    expect((await put(draft.id, "a.bin", "abc", { "content-length": "5" })).statusCode).not.toBe(201);
    expect((await server.inject({ method: "PUT", url: `/v1/outbox/${draft.id}/files`, headers: { authorization: `Bearer ${bot}`, "content-type": "application/octet-stream" }, payload: "abc" })).statusCode).toBe(400);
  });

  it("still checks known types strictly: a jpg must be a jpg, sent as an image with its size", async () => {
    const draft = await createDraft();
    expect((await put(draft.id, "anh.jpg", pdf(), { "content-type": "image/jpeg" })).statusCode).toBe(415);
    const ok = await put(draft.id, "anh.jpg", jpeg(30, 40), { "content-type": "image/jpeg" });
    expect(ok.json()).toMatchObject({ kind: "image", width: 30, height: 40 });
    const viaBase64 = await base64(draft.id, "bao-gia.pdf", "application/octet-stream", pdf());
    expect(viaBase64.json()).toMatchObject({ kind: "file", media_type: "application/pdf" });
  });

  it("refuses to send when the file on disk is missing or changed", async () => {
    const draft = await createDraft();
    const added = (await put(draft.id, "a.bin", Buffer.from("noi dung"))).json<DraftFile>();
    await writeFile(join(dir, added.id), "doi noi dung");
    const changed = await send(draft.id);
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({ error: { code: "file_expired" } });
    await rm(join(dir, added.id));
    expect((await send(draft.id)).json()).toMatchObject({ error: { code: "file_expired" } });
    expect(client.sent).toEqual([]);
  });

  it("removes the file from disk with the row, and cleans old drafts, orphans and stale uploads", async () => {
    const draft = await createDraft();
    const a = (await put(draft.id, "a.bin", Buffer.from("a"))).json<DraftFile>();
    const b = (await put(draft.id, "b.bin", Buffer.from("b"))).json<DraftFile>();
    expect((await server.inject({ method: "DELETE", url: `/v1/outbox/${draft.id}/files/${a.id}`, headers: { authorization: `Bearer ${bot}` } })).statusCode).toBe(204);
    expect(await onDisk()).toEqual([b.id]);

    await writeFile(join(dir, "999"), "mo coi");
    await writeFile(join(dir, "998"), "vua doi ten, giao dich chua xong");
    await utimes(join(dir, "999"), new Date(Date.now() - 60 * 60_000), new Date(Date.now() - 60 * 60_000));
    await writeFile(join(dir, "upload-cu"), "tai do");
    await writeFile(join(dir, "upload-moi"), "dang tai");
    const old = new Date(Date.now() - 2 * 24 * 60 * 60_000);
    await utimes(join(dir, "upload-cu"), old, old);
    await query("UPDATE outbox SET created_at = now() - interval '31 days' WHERE id = $1", [draft.id]);

    const service = new OutboxService(database.pool, () => client, process.env, dir);
    expect(await service.cleanupFiles()).toBe(1);
    // 998 còn mới (có thể đang giữa đổi tên và COMMIT): chưa xoá.
    expect(await onDisk()).toEqual(["998", "upload-moi"]);
    expect((await query("SELECT purged_at IS NOT NULL AS purged FROM outbox_files WHERE id = $1", [b.id])).rows).toEqual([{ purged: true }]);
    expect((await send(draft.id)).json()).toMatchObject({ error: { code: "file_expired" } });
  });
});
