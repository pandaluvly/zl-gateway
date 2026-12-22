// Gửi và nhận file qua API (spec 2026-12-18): tải file khách gửi qua fetch giả (không gọi mạng thật), tệp kèm của nháp,
// gửi nháp có file tới client Zalo giả.
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import { createTestDatabase } from "../test/database.js";
import { exe, gif, jpeg, pdf, png } from "../test/fileFixtures.js";
import { FakeZaloClient } from "../zalo/client.js";
import { type FetchFn } from "./messageFile.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);
const CDN = "https://f21-zpc.zdn.vn/jpg/1/anh.jpg";
const FILE_CDN = "https://dl.dlfl.vn/file/bao-gia";
const MB = 1024 * 1024;
/** Trần nhỏ cho test (mặc định thật là 2 GB). */
const MAX_DOWNLOAD_BYTES = 25 * MB;

type DraftFile = { id: string; kind: string; filename: string; media_type: string; size: number; width: number | null; height: number | null };
type Draft = { id: string; text: string; status: string; error: string | null; files: DraftFile[] };

describe.skipIf(!testDatabaseUrl)("API v1 files", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  /** Phản hồi kế tiếp của CDN giả; mỗi lần gọi ghi URL. */
  let cdn: (url: string) => Promise<Response>;
  const fetched: string[] = [];
  const keys: Record<"bot" | "bep" | "reader", string> = { bot: "", bep: "", reader: "" };

  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const call = (method: "GET" | "POST" | "DELETE", url: string, key: string, payload?: object) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const createDraft = async (thread = "g-bep", text = "Dạ em gửi anh ạ") => {
    const response = await call("POST", "/v1/outbox", keys.bot, { thread_id: thread, text, source: "llm" });
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Draft>();
  };
  const upload = (id: string, filename: string, mediaType: string, bytes: Buffer | string, key = keys.bot) =>
    call("POST", `/v1/outbox/${id}/files`, key, { filename, media_type: mediaType, data_base64: typeof bytes === "string" ? bytes : bytes.toString("base64") });

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "files_api");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    for (const [id, type, tag] of [["g-bep", "group", "bep"], ["g-nang", "group", null], ["u-khach", "user", null]] as const) {
      await query("INSERT INTO threads (id,account_id,type,name) VALUES ($1,1,$2,$1)", [id, type]);
      if (tag) {
        await query("INSERT INTO tags (name) VALUES ($1) ON CONFLICT DO NOTHING", [tag]);
        await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual')", [id, tag]);
      }
    }
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.bep = (await createKey(database.pool, { name: "bep", all: false, tags: ["bep"], threadIds: [], canDraft: true })).key;
    keys.reader = (await createKey(database.pool, { name: "reader", all: false, tags: ["bep"], threadIds: [] })).key;
    const fetchMedia: FetchFn = async (input) => {
      fetched.push(String(input));
      return cdn(String(input));
    };
    server = buildServer({ pool: database.pool, encryptionKey, listenerStatus: () => "connected", zaloClient: () => client, fetchMedia, maxDownloadBytes: MAX_DOWNLOAD_BYTES });
    await server.ready();
  });

  beforeEach(async () => {
    await query("TRUNCATE outbox, outbox_files, api_events, messages RESTART IDENTITY");
    for (const thread of ["g-bep", "g-nang", "u-khach"]) {
      await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ($1,$2,'u-khach',now() - interval '1 hour','hỏi','{}')", [`m-${thread}`, thread]);
    }
    fetched.length = 0;
    cdn = async () => { throw new Error("CDN không được gọi trong test này"); };
    client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    vi.stubEnv("SEND_MODE", "approve");
  });

  afterEach(() => { vi.unstubAllEnvs(); });

  afterAll(async () => {
    await server?.close();
    await database?.drop();
  });

  describe("GET /v1/messages/{msg_id}/file", () => {
    const addPhoto = (msgId: string, thread: string, attachment: object, type = "chat.photo") => query(
      "INSERT INTO messages (msg_id,thread_id,sender_uid,ts,msg_type,attachment,raw) VALUES ($1,$2,'u-khach',now(),$3,$4,'{}')",
      [msgId, thread, type, attachment],
    );

    it("streams the photo bytes with headers, and lists the message with a `file` field", async () => {
      await addPhoto("p1", "g-bep", { href: CDN, params: JSON.stringify({ hd: "https://f21-zpc.zdn.vn/jpg/1/hd.jpg", fileSize: 900 }) });
      const bytes = jpeg(10, 20);
      cdn = async () => new Response(new Uint8Array(bytes), { headers: { "content-type": "image/jpeg" } });
      const response = await call("GET", "/v1/messages/p1/file", keys.reader);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.rawPayload.equals(bytes)).toBe(true);
      expect(response.headers).toMatchObject({
        "content-type": "image/jpeg", "content-disposition": "attachment; filename=\"p1.jpg\"; filename*=UTF-8''p1.jpg", "cache-control": "no-store",
      });
      expect(fetched).toEqual(["https://f21-zpc.zdn.vn/jpg/1/hd.jpg"]);

      const listed = await call("GET", "/v1/threads/g-bep/messages", keys.reader);
      const items = listed.json<{ data: { msg_id: string; file: unknown; attachment: unknown }[] }>().data;
      expect(items.find((item) => item.msg_id === "p1")).toMatchObject({ file: { kind: "image", name: "p1.jpg", size: 900, ext: "jpg" }, attachment: { href: CDN } });
      expect(items.find((item) => item.msg_id === "m-g-bep")?.file).toBeNull();
      const all = await call("GET", "/v1/messages", keys.reader);
      expect(all.json<{ data: { msg_id: string; file: unknown }[] }>().data.find((item) => item.msg_id === "p1")?.file).toMatchObject({ kind: "image" });
    });

    it("names a file from its title and sniffs a generic content-type", async () => {
      await addPhoto("f1", "g-bep", { href: FILE_CDN, title: "Báo giá T12.pdf", params: { fileExt: "pdf", fileSize: 1234 } }, "share.file");
      cdn = async () => new Response(new Uint8Array(pdf()), { headers: { "content-type": "application/octet-stream" } });
      const response = await call("GET", "/v1/messages/f1/file", keys.reader);
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("application/pdf");
      expect(response.headers["content-disposition"]).toBe("attachment; filename=\"Bao gia T12.pdf\"; filename*=UTF-8''B%C3%A1o%20gi%C3%A1%20T12.pdf");
    });

    it("answers 404 not_found for a message outside the key's scope exactly like a missing one, without calling the CDN", async () => {
      await addPhoto("p-out", "g-nang", { href: CDN });
      const outside = await call("GET", "/v1/messages/p-out/file", keys.reader);
      const missing = await call("GET", "/v1/messages/khong-co/file", keys.reader);
      expect([outside.statusCode, missing.statusCode]).toEqual([404, 404]);
      expect(outside.json()).toEqual(missing.json());
      expect(outside.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
      expect(fetched).toEqual([]);
    });

    it("answers 404 no_file for a text message and a recalled photo", async () => {
      await addPhoto("recalled", "g-bep", { href: CDN });
      await query("UPDATE messages SET recalled_at = now() WHERE msg_id = 'recalled'");
      for (const id of ["m-g-bep", "recalled"]) {
        const response = await call("GET", `/v1/messages/${id}/file`, keys.reader);
        expect(response.statusCode, id).toBe(404);
        expect(response.json()).toMatchObject({ error: { code: "no_file" } });
      }
      expect(fetched).toEqual([]);
    });

    it("answers 502 file_unavailable for a foreign host or http link without calling it, a foreign redirect, or a CDN error", async () => {
      await addPhoto("evil", "g-bep", { href: "https://evil.example/a.jpg" });
      await addPhoto("plain", "g-bep", { href: "http://f21-zpc.zdn.vn/a.jpg" });
      for (const id of ["evil", "plain"]) {
        const response = await call("GET", `/v1/messages/${id}/file`, keys.reader);
        expect(response.statusCode, id).toBe(502);
        expect(response.json()).toMatchObject({ error: { code: "file_unavailable" } });
      }
      expect(fetched).toEqual([]);

      await addPhoto("moved", "g-bep", { href: CDN });
      cdn = async () => new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
      const moved = await call("GET", "/v1/messages/moved/file", keys.reader);
      expect(moved.statusCode).toBe(502);
      expect(fetched).toEqual([CDN]);

      cdn = async () => new Response("expired", { status: 403 });
      expect((await call("GET", "/v1/messages/moved/file", keys.reader)).statusCode).toBe(502);
    });

    it("answers 413 file_too_large past the cap: from Zalo's size without calling the CDN, or from content-length", async () => {
      await addPhoto("big", "g-bep", { href: FILE_CDN, title: "to.pdf", params: JSON.stringify({ fileSize: MAX_DOWNLOAD_BYTES + 1 }) }, "share.file");
      const known = await call("GET", "/v1/messages/big/file", keys.reader);
      expect(known.statusCode).toBe(413);
      expect(known.json()).toMatchObject({ error: { code: "file_too_large", message: expect.stringContaining("25 MB") } });
      expect(fetched).toEqual([]);

      await addPhoto("big2", "g-bep", { href: CDN });
      cdn = async () => new Response("x", { headers: { "content-length": String(MAX_DOWNLOAD_BYTES + 1) } });
      const declared = await call("GET", "/v1/messages/big2/file", keys.reader);
      expect(declared.statusCode).toBe(413);
    });

    it("cuts the response when the CDN sends more than the cap without declaring it", async () => {
      await addPhoto("big3", "g-bep", { href: CDN });
      cdn = async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 27; i += 1) controller.enqueue(new Uint8Array(MB));
          controller.close();
        },
      }));
      // Đã trả 200 rồi mới vượt: kết nối bị cắt, app không nhận đủ (inject báo lỗi, hay nhận thiếu).
      const response = await call("GET", "/v1/messages/big3/file", keys.reader).then((value) => value, () => null);
      if (response !== null) expect(response.rawPayload.length).toBeLessThanOrEqual(MAX_DOWNLOAD_BYTES);
    });

    it("downloads a video, a voice message and a gif", async () => {
      await addPhoto("vid", "g-bep", { href: "https://video-stal-1.dlmd.me/v", params: JSON.stringify({ duration: 5000, fileSize: 3 }) }, "chat.video.msg");
      await addPhoto("voi", "g-bep", { href: "https://voice-aac-dl.zdn.vn/a.aac", params: JSON.stringify({ m4a: "https://voice-aac-dl.zdn.vn/a.m4a" }) }, "chat.voice");
      cdn = async () => new Response("abc", { headers: { "content-type": "video/mp4", "content-length": "3" } });
      const video = await call("GET", "/v1/messages/vid/file", keys.reader);
      expect(video.statusCode).toBe(200);
      expect(video.headers["content-type"]).toBe("video/mp4");
      expect(video.headers["content-length"]).toBe("3");
      expect(video.headers["content-disposition"]).toContain("vid.mp4");
      expect(video.headers["x-content-type-options"]).toBe("nosniff");
      cdn = async () => new Response("aac");
      const voice = await call("GET", "/v1/messages/voi/file", keys.reader);
      expect(voice.statusCode).toBe(200);
      expect(voice.headers["content-disposition"]).toContain("voi.m4a");
      expect(fetched).toEqual(["https://video-stal-1.dlmd.me/v", "https://voice-aac-dl.zdn.vn/a.m4a"]);
    });

    it("never logs the link or the file name", async () => {
      await addPhoto("f2", "g-bep", { href: FILE_CDN, title: "Hợp đồng bí mật.pdf" }, "share.file");
      const logs = [vi.spyOn(console, "log").mockImplementation(() => undefined), vi.spyOn(console, "error").mockImplementation(() => undefined)];
      try {
        cdn = async () => new Response(new Uint8Array(pdf()));
        expect((await call("GET", "/v1/messages/f2/file", keys.reader)).statusCode).toBe(200);
        cdn = async () => new Response("x", { status: 500 });
        expect((await call("GET", "/v1/messages/f2/file", keys.reader)).statusCode).toBe(502);
        const written = logs.flatMap((spy) => spy.mock.calls.flat()).map(String).join("\n");
        expect(written).toContain("f2");
        expect(written).not.toContain("dlfl.vn");
        expect(written).not.toContain("bí mật");
      } finally {
        for (const spy of logs) spy.mockRestore();
      }
    });
  });

  describe("draft files", () => {
    it("answers 403 to a key without outbox and 404 to a draft outside the key's scope", async () => {
      const inside = await createDraft("g-bep");
      const outside = await createDraft("g-nang");
      expect((await upload(inside.id, "a.pdf", "application/pdf", pdf(), keys.reader)).statusCode).toBe(403);
      expect((await call("DELETE", `/v1/outbox/${inside.id}/files/1`, keys.reader)).statusCode).toBe(403);
      const out = await upload(outside.id, "a.pdf", "application/pdf", pdf(), keys.bep);
      expect(out.statusCode).toBe(404);
      expect(out.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
      const file = (await upload(outside.id, "a.pdf", "application/pdf", pdf())).json<DraftFile>();
      expect((await call("DELETE", `/v1/outbox/${outside.id}/files/${file.id}`, keys.bep)).statusCode).toBe(404);
      expect((await query("SELECT count(*)::int AS n FROM outbox_files")).rows[0]).toEqual({ n: 1 });
    });

    it("stores an image with its size, lists it on the draft without bytes, and removes it", async () => {
      const draft = await createDraft();
      const response = await upload(draft.id, "anh.png", "image/png", png(800, 600));
      expect(response.statusCode, response.body).toBe(201);
      const file = response.json<DraftFile>();
      expect(file).toEqual({ id: expect.any(String), kind: "image", filename: "anh.png", media_type: "image/png", size: png(800, 600).length, width: 800, height: 600 });
      const pdfFile = (await upload(draft.id, "Báo giá.pdf", "application/pdf", pdf())).json<DraftFile>();
      expect(pdfFile).toMatchObject({ kind: "file", width: null, height: null });

      const got = await call("GET", `/v1/outbox/${draft.id}`, keys.bot);
      expect(got.json<Draft>().files).toEqual([file, pdfFile]);
      expect(got.body).not.toContain("data");
      const listed = await call("GET", "/v1/outbox", keys.bot);
      expect(listed.json<{ data: Draft[] }>().data[0]?.files).toHaveLength(2);
      const row = (await query("SELECT sha256, octet_length(data) AS bytes, created_by FROM outbox_files WHERE id = $1", [file.id])).rows[0];
      expect(row).toMatchObject({ bytes: png(800, 600).length, created_by: "bot" });

      expect((await call("DELETE", `/v1/outbox/${draft.id}/files/${file.id}`, keys.bot)).statusCode).toBe(204);
      expect((await call("DELETE", `/v1/outbox/${draft.id}/files/${file.id}`, keys.bot)).statusCode).toBe(404);
      expect((await call("DELETE", `/v1/outbox/${draft.id}/files/abc`, keys.bot)).statusCode).toBe(404);
      expect((await call("GET", `/v1/outbox/${draft.id}`, keys.bot)).json<Draft>().files).toEqual([pdfFile]);
    });

    it("answers 415 when the type, the extension and the bytes do not agree, or the file can run", async () => {
      const draft = await createDraft();
      for (const [filename, mediaType, bytes] of [
        ["anh.png", "image/png", jpeg(1, 1)], ["anh.jpg", "image/png", png(1, 1)], ["app.exe", "application/x-msdownload", exe()],
        ["bao-gia.pdf", "application/pdf", exe()], ["moi.docx", "application/pdf", pdf()], ["moi.docx", "application/octet-stream", exe()],
        ["virus.ex5", "application/octet-stream", exe()], ["script.ex5", "text/plain", Buffer.from("#!/bin/sh\nrm -rf /")], ["cai.py", "text/plain", Buffer.from("print(1)")], ["anh.png", "image/png", Buffer.from("không phải ảnh")],
      ] as const) {
        const response = await upload(draft.id, filename, mediaType, bytes);
        expect(response.statusCode, filename).toBe(415);
        expect(response.json()).toMatchObject({ error: { code: "unsupported_media_type" } });
      }
      expect((await query("SELECT count(*)::int AS n FROM outbox_files")).rows[0]).toEqual({ n: 0 });
    });

    it("answers 400 for bad base64, an empty file, a bad file name or a malformed body", async () => {
      const draft = await createDraft();
      for (const data of ["không phải base64", "YWJj\n", "YWJ", "YW=j"]) {
        const response = await upload(draft.id, "a.txt", "text/plain", data);
        expect(response.statusCode, data).toBe(400);
        expect(response.json()).toMatchObject({ error: { code: "invalid_base64" } });
      }
      expect((await upload(draft.id, "a.txt", "text/plain", "")).statusCode).toBe(400);
      for (const filename of ["../a.pdf", "a/b.pdf", "a\nb.pdf", " a.pdf", "a".repeat(201)]) {
        expect((await upload(draft.id, filename, "application/pdf", pdf())).statusCode, filename).toBe(400);
      }
      expect((await call("POST", `/v1/outbox/${draft.id}/files`, keys.bot, { filename: "a.pdf", media_type: "application/pdf" })).statusCode).toBe(400);
      expect((await call("POST", `/v1/outbox/${draft.id}/files`, keys.bot, { filename: "a.pdf", media_type: "application/pdf", data_base64: pdf().toString("base64"), extra: 1 })).statusCode).toBe(400);
    });

    it("caps a draft at 5 files, 20 MB per file and 25 MB in total", async () => {
      const draft = await createDraft();
      const big = (megabytes: number) => Buffer.concat([pdf(), Buffer.alloc(megabytes * MB - pdf().length)]);

      const tooBig = await upload(draft.id, "lon.pdf", "application/pdf", Buffer.concat([big(20), Buffer.from("x")]));
      expect(tooBig.statusCode).toBe(413);
      expect(tooBig.json()).toMatchObject({ error: { code: "file_too_large" } });
      expect((await upload(draft.id, "vua.pdf", "application/pdf", big(20))).statusCode).toBe(201);
      const total = await upload(draft.id, "them.pdf", "application/pdf", big(6));
      expect(total.statusCode).toBe(413);
      expect(total.json()).toMatchObject({ error: { code: "draft_too_large" } });

      const other = await createDraft();
      for (let index = 0; index < 5; index += 1) expect((await upload(other.id, `${index}.pdf`, "application/pdf", pdf())).statusCode).toBe(201);
      const sixth = await upload(other.id, "5.pdf", "application/pdf", pdf());
      expect(sixth.statusCode).toBe(409);
      expect(sixth.json()).toMatchObject({ error: { code: "too_many_files" } });
    }, 60_000);

    it("refuses to add or remove files once the draft is not a draft any more", async () => {
      const draft = await createDraft();
      const file = (await upload(draft.id, "a.pdf", "application/pdf", pdf())).json<DraftFile>();
      await call("POST", `/v1/outbox/${draft.id}/reject`, keys.bot);
      const add = await upload(draft.id, "b.pdf", "application/pdf", pdf());
      expect(add.statusCode).toBe(409);
      expect(add.json()).toMatchObject({ error: { code: "invalid_state" } });
      expect((await call("DELETE", `/v1/outbox/${draft.id}/files/${file.id}`, keys.bot)).statusCode).toBe(409);
      expect((await call("GET", `/v1/outbox/${draft.id}`, keys.bot)).json<Draft>().files).toHaveLength(1);
    });
  });

  describe("send with files", () => {
    it("accepts a blank draft, refuses to send it without files (400 empty_message, draft unchanged)", async () => {
      const draft = await createDraft("u-khach", "   ");
      expect(draft.text).toBe("");
      const response = await call("POST", `/v1/outbox/${draft.id}/send`, keys.bot, { confirm: true });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "empty_message" } });
      expect((await call("GET", `/v1/outbox/${draft.id}`, keys.bot)).json<Draft>()).toMatchObject({ status: "draft" });
      expect(client.sent).toEqual([]);
    });

    it("sends the text with every file as one send, in the order they were added", async () => {
      const draft = await createDraft("g-bep", "Dạ em gửi anh báo giá ạ");
      await upload(draft.id, "anh.gif", "image/gif", gif(32, 16));
      await upload(draft.id, "bao-gia.pdf", "application/pdf", pdf());
      const response = await call("POST", `/v1/outbox/${draft.id}/send`, keys.bot, { confirm: true });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json<Draft>()).toMatchObject({ status: "sent", files: [{ filename: "anh.gif" }, { filename: "bao-gia.pdf" }] });
      expect(client.sent).toEqual([{
        text: "Dạ em gửi anh báo giá ạ", threadId: "g-bep", kind: "group",
        attachments: [
          { data: gif(32, 16), filename: "anh.gif", totalSize: gif(32, 16).length, width: 32, height: 16 },
          { data: pdf(), filename: "bao-gia.pdf", totalSize: pdf().length },
        ],
      }]);
    });

    it("sends a file-only draft with empty text, counted as a single send", async () => {
      await query("INSERT INTO outbox (thread_id,text,source,status,approved_at,sent_at) SELECT 'g-bep','x','llm','sent',now(),now() FROM generate_series(1,9)");
      const draft = await createDraft("u-khach", "");
      for (let index = 0; index < 5; index += 1) await upload(draft.id, `${index}.jpg`, "image/jpeg", jpeg(10, 10));
      expect((await call("POST", `/v1/outbox/${draft.id}/send`, keys.bot, { confirm: true })).statusCode).toBe(200);
      expect(client.sent).toHaveLength(1);
      expect(client.sent[0]).toMatchObject({ text: "", threadId: "u-khach", kind: "user" });
      expect(client.sent[0]?.attachments).toHaveLength(5);
      // 9 + 1 = 10 lần gửi trong 10 phút: lần sau bị chặn, dù nháp vừa rồi có 5 file.
      const next = await createDraft("u-khach", "nữa");
      expect((await call("POST", `/v1/outbox/${next.id}/send`, keys.bot, { confirm: true })).statusCode).toBe(429);
    });

    it("answers 409 file_expired when a file's bytes were cleared, and sends nothing", async () => {
      const draft = await createDraft();
      await upload(draft.id, "a.pdf", "application/pdf", pdf());
      await query("UPDATE outbox_files SET data = NULL");
      const response = await call("POST", `/v1/outbox/${draft.id}/send`, keys.bot, { confirm: true });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: "file_expired" } });
      expect(client.sent).toEqual([]);
      expect((await call("GET", `/v1/outbox/${draft.id}`, keys.bot)).json<Draft>()).toMatchObject({ status: "draft" });
    });

    it("clears old file bytes when the server starts", async () => {
      const draft = await createDraft();
      await upload(draft.id, "a.pdf", "application/pdf", pdf());
      await query("UPDATE outbox SET status='sent', created_at=now() - interval '9 days', approved_at=now() - interval '8 days', sent_at=now() - interval '8 days'");
      const other = buildServer({ pool: database.pool, encryptionKey, listenerStatus: () => "connected" });
      await other.ready();
      await other.close();
      expect((await query("SELECT data, filename FROM outbox_files")).rows).toEqual([{ data: null, filename: "a.pdf" }]);
    });

    it("still refuses with SEND_MODE off before reading any file", async () => {
      vi.stubEnv("SEND_MODE", "off");
      const draft = await createDraft();
      await upload(draft.id, "a.pdf", "application/pdf", pdf());
      expect((await call("POST", `/v1/outbox/${draft.id}/send`, keys.bot, { confirm: true })).json()).toMatchObject({ error: { code: "send_disabled" } });
      expect(client.sent).toEqual([]);
    });
  });
});
