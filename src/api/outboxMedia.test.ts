// Nháp tin thoại và video (spec 2026-12-29): tải file lên Zalo trước, rồi mới gửi. Client Zalo giả, không đi đâu cả.
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createKey } from "../admin.js";
import { OutboxSendFailedError, OutboxService } from "../outbox/index.js";
import { createTestDatabase } from "../test/database.js";
import { aac, jpeg, mp4, pdf, png } from "../test/fileFixtures.js";
import { FakeZaloClient } from "../zalo/client.js";
import { buildServer } from "./server.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = Buffer.alloc(32, 7);

type Draft = { id: string; kind: string; status: string; error: string | null; zalo_msg_ids: string[]; files: { id: string; media_type: string }[] };
type Failure = { error: { code: string; message: string }; item?: Draft };

describe.skipIf(!testDatabaseUrl)("API v1 voice and video drafts", () => {
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: FastifyInstance;
  let client: FakeZaloClient;
  const keys = { bot: "", bep: "", reader: "" };

  const query = (sql: string, params?: unknown[]) => database.pool.query(sql, params);
  const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object, key = keys.bot) =>
    server.inject({ method, url, headers: { authorization: `Bearer ${key}` }, ...(payload === undefined ? {} : { payload }) });
  const create = (body: object, key = keys.bot) => call("POST", "/v1/outbox", { thread_id: "g1", source: "llm", text: "", ...body }, key);
  const created = async (body: object) => {
    const response = await create(body);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Draft>();
  };
  const attach = (id: string, filename: string, bytes: Buffer, key = keys.bot) =>
    call("POST", `/v1/outbox/${id}/files`, { filename, media_type: "application/octet-stream", data_base64: bytes.toString("base64") }, key);
  const attached = async (id: string, filename: string, bytes: Buffer) => {
    const response = await attach(id, filename, bytes);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string; media_type: string }>();
  };
  const voiceDraft = async () => {
    const draft = await created({ kind: "voice" });
    await attached(draft.id, "loi-nhan.m4a", mp4("M4A "));
    return draft;
  };
  /** Bìa thêm trước video: thứ tự thêm không được làm lẫn hai link. */
  const videoDraft = async (options: object = {}, text = "Tiệc cưới") => {
    const draft = await created({ kind: "video", text, options });
    await attached(draft.id, "bia.jpg", jpeg(720, 1280));
    await attached(draft.id, "tiec.mp4", mp4("isom"));
    return draft;
  };
  const send = (id: string, key = keys.bot) => call("POST", `/v1/outbox/${id}/send`, { confirm: true }, key);
  const stored = async (id: string) => (await query("SELECT status, error FROM outbox WHERE id = $1", [id])).rows[0] as { status: string; error: string | null };
  const specials = () => client.sent.map((entry) => entry.special);

  beforeAll(async () => {
    database = await createTestDatabase(testDatabaseUrl ?? "", "outbox_media");
    await query("INSERT INTO accounts (zalo_uid) VALUES ('me')");
    await query("INSERT INTO threads (id,account_id,type,name) VALUES ('g1',1,'group','g1'),('g-bep',1,'group','g-bep'),('u-im',1,'user','u-im')");
    await query("INSERT INTO tags (name) VALUES ('bep')");
    await query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ('g-bep','bep','manual')");
    keys.bot = (await createKey(database.pool, { name: "bot", all: true, tags: [], threadIds: [], canDraft: true })).key;
    keys.bep = (await createKey(database.pool, { name: "bep", all: false, tags: ["bep"], threadIds: [], canDraft: true })).key;
    keys.reader = (await createKey(database.pool, { name: "reader", all: true, tags: [], threadIds: [] })).key;
    server = buildServer({ pool: database.pool, encryptionKey, listenerStatus: () => "connected", zaloClient: () => client });
    await server.ready();
  });

  beforeEach(async () => {
    await query("TRUNCATE outbox, outbox_files, api_events, messages RESTART IDENTITY");
    await query("INSERT INTO messages (msg_id,thread_id,sender_uid,ts,text,raw) VALUES ('m1','g1','u-an',now() - interval '1 hour','hỏi','{}')");
    client = Object.assign(new FakeZaloClient(), { ownId: "me" });
    client.sendScript = async () => ({ msgId: "z-1", msgIds: ["z-1"] });
    vi.stubEnv("SEND_MODE", "approve");
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    await server?.close();
    await database?.drop();
  });

  it("uploads a voice file to its own chat, then sends the link Zalo returned, once each", async () => {
    client.uploadScript = async () => ["https://file-gia.dlfl.vn/thoai"];
    const draft = await voiceDraft();
    expect(client.calls).toEqual([]);
    const response = await send(draft.id);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json<Draft>()).toMatchObject({ status: "sent", error: null, zalo_msg_ids: ["z-1"] });
    expect(client.calls).toEqual(["uploadMedia:g1:group", "sendSpecial:sendVoice:g1:group"]);
    expect(client.uploads[0]!.files).toEqual([{ data: mp4("M4A "), filename: "loi-nhan.m4a", totalSize: mp4("M4A ").length }]);
    expect(specials()).toEqual([{ name: "sendVoice", voiceUrl: "https://file-gia.dlfl.vn/thoai" }]);
    // Gửi rồi thì không gửi lại được.
    expect((await send(draft.id)).statusCode).toBe(409);
    expect(client.sent).toHaveLength(1);
  });

  it("sends a video with its cover and caption, taking the size from the cover when none is given", async () => {
    client.uploadScript = async (files) => files.map((file) => `https://${file.filename.endsWith("mp4") ? "video-gia.dlmd.me" : "photo-gia.zdn.vn"}/x`);
    expect((await send((await videoDraft()).id)).statusCode).toBe(200);
    expect((await send((await videoDraft({ duration: 12, width: 1920, height: 1080 }, "")).id)).statusCode).toBe(200);
    expect(client.uploads[0]!.files.map((file) => file.filename)).toEqual(["tiec.mp4", "bia.jpg"]);
    expect(client.uploads[0]!.files[1]).toMatchObject({ width: 720, height: 1280 });
    const links = { videoUrl: "https://video-gia.dlmd.me/x", thumbnailUrl: "https://photo-gia.zdn.vn/x" };
    expect(specials()).toEqual([
      { name: "sendVideo", ...links, msg: "Tiệc cưới", width: 720, height: 1280 },
      { name: "sendVideo", ...links, msg: "", width: 1920, height: 1080, durationMs: 12_000 },
    ]);
  });

  it("does not send a voice draft without audio, or a video without its cover or its mp4", async () => {
    const voice = await created({ kind: "voice" });
    const noCover = await created({ kind: "video" });
    await attached(noCover.id, "a.mp4", mp4("isom"));
    const noVideo = await created({ kind: "video", text: "Chỉ có bìa" });
    await attached(noVideo.id, "a.png", png(10, 10));
    for (const { id } of [voice, noCover, noVideo]) {
      const response = await send(id);
      expect(response.statusCode).toBe(409);
      expect(response.json<Failure>().error.code).toBe("missing_file");
      expect(await stored(id)).toEqual({ status: "draft", error: null });
    }
    expect(client.calls).toEqual([]);
  });

  it("accepts only the right file types, whatever type the app declares", async () => {
    const voice = await created({ kind: "voice" });
    for (const [name, bytes] of [["a.mp3", Buffer.from("ID3\x04aaaaaaaaaaaa")], ["a.m4a", pdf()], ["a.aac", mp4("M4A ")], ["a.mp4", mp4("isom")], ["a.jpg", jpeg(1, 1)], ["a.pdf", pdf()]] as const) {
      const response = await attach(voice.id, name, bytes);
      expect([name, response.statusCode, response.json<Failure>().error.code]).toEqual([name, 415, "unsupported_media_type"]);
    }
    const video = await created({ kind: "video" });
    for (const [name, bytes] of [["a.mov", mp4("qt  ")], ["a.mp4", mp4("qt  ")], ["a.mp4", pdf()], ["a.jpg", png(1, 1)], ["a.gif", Buffer.from("GIF89a")], ["a.m4a", mp4("M4A ")]] as const) {
      expect([name, (await attach(video.id, name, bytes)).statusCode]).toEqual([name, 415]);
    }
    expect((await query("SELECT count(*)::int AS n FROM outbox_files")).rows[0]).toEqual({ n: 0 });
  });

  it("keeps one file per place, and lets a removed file be replaced", async () => {
    const voice = await created({ kind: "voice" });
    const first = await attached(voice.id, "a.aac", aac());
    expect(first.media_type).toBe("audio/aac");
    expect((await attach(voice.id, "b.m4a", mp4("M4A "))).json<Failure>().error.code).toBe("too_many_files");
    expect((await call("DELETE", `/v1/outbox/${voice.id}/files/${first.id}`)).statusCode).toBe(204);
    await attached(voice.id, "b.m4a", mp4("M4A "));

    const video = await created({ kind: "video" });
    await attached(video.id, "a.jpg", jpeg(1, 1));
    expect((await attach(video.id, "b.png", png(1, 1))).statusCode).toBe(409);
    await attached(video.id, "a.mp4", mp4("mp42"));
    // Nháp đầy: tải lên thô bị từ chối trước khi nhận byte.
    const raw = await server.inject({ method: "PUT", url: `/v1/outbox/${video.id}/files?filename=b.mp4`, headers: { authorization: `Bearer ${keys.bot}`, "content-type": "video/mp4" }, payload: mp4("isom") });
    expect([raw.statusCode, raw.json<Failure>().error.code]).toEqual([409, "too_many_files"]);
  });

  it("checks text and options when the draft is made or edited", async () => {
    for (const body of [
      { kind: "voice", text: "có chữ" }, { kind: "voice", options: { duration: 3 } }, { kind: "video", options: { width: 100 } },
      { kind: "video", options: { duration: 0 } }, { kind: "video", options: { url: "https://example.com/a.mp4" } }, { kind: "message", text: "x", options: { duration: 3 } },
    ]) expect((await create(body)).statusCode, JSON.stringify(body)).toBe(400);
    const video = await videoDraft({ duration: 5 });
    expect((await call("PATCH", `/v1/outbox/${video.id}`, { text: "Chú thích mới" })).json()).toMatchObject({ text: "Chú thích mới", options: { duration: 5 } });
    expect((await call("PATCH", `/v1/outbox/${(await voiceDraft()).id}`, { text: "chữ" })).statusCode).toBe(400);
  });

  it("keeps every outbox guard: send mode, confirm, key rights and scope, cold chats, send limits", async () => {
    const draft = await voiceDraft();
    vi.stubEnv("SEND_MODE", "off");
    expect((await send(draft.id)).json<Failure>().error.code).toBe("send_disabled");
    vi.stubEnv("SEND_MODE", "approve");
    expect((await call("POST", `/v1/outbox/${draft.id}/send`, {})).statusCode).toBe(400);
    expect((await send(draft.id, keys.reader)).statusCode).toBe(403);
    expect((await send(draft.id, keys.bep)).statusCode).toBe(404);
    expect((await attach(draft.id, "a.m4a", mp4("M4A "), keys.bep)).statusCode).toBe(404);
    expect((await create({ kind: "voice" }, keys.bep)).statusCode).toBe(404);

    const cold = await created({ kind: "voice", thread_id: "u-im" });
    await attached(cold.id, "a.m4a", mp4("M4A "));
    expect((await send(cold.id)).json<Failure>().error.code).toBe("no_recent_incoming");

    vi.stubEnv("SEND_MAX_PER_10_MIN", "1");
    await query("INSERT INTO outbox (thread_id,text,source,status,sent_at) VALUES ('g1','x','manual','sent',now())");
    expect((await send(draft.id)).statusCode).toBe(429);
    expect(client.calls).toEqual([]);
    expect(await stored(draft.id)).toEqual({ status: "draft", error: null });
  });

  it.each([
    ["an unknown host", async () => ["https://example.com/a"], "upload_unknown_host"],
    ["a look-alike host", async () => ["https://dlfl.vn.example.com/a"], "upload_unknown_host"],
    ["plain http", async () => ["http://file-gia.dlfl.vn/a"], "upload_unknown_host"],
    ["no link", async () => [null], "upload_failed"],
    ["no result", async () => [], "upload_failed"],
    ["a Zalo error", async () => { throw Object.assign(new Error("chi tiết riêng"), { code: 114 }); }, "upload_zalo_114"],
    ["a network error", async () => { throw new Error("fetch failed"); }, "upload_network"],
    ["an unknown error", async () => { throw new Error("https://file-gia.dlfl.vn/bi-mat"); }, "upload_failed"],
  ] as const)("sends nothing when the upload ends with %s, and says so", async (_name, script, code) => {
    const logged: string[] = [];
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((chunk) => { logged.push(String(chunk)); return true; });
    client.uploadScript = script;
    const draft = await voiceDraft();
    const response = await send(draft.id);
    expect(response.statusCode).toBe(502);
    expect(response.json<Failure>()).toMatchObject({ error: { code: "upload_failed" }, item: { status: "failed", error: code } });
    expect(client.sent).toEqual([]);
    expect(client.uploads).toHaveLength(1);
    for (const secret of ["bi-mat", "chi tiết riêng", "example.com", "dlfl.vn"]) expect(logged.join("") + response.body).not.toContain(secret);
  });

  it("refuses a video when only the cover link is foreign", async () => {
    client.uploadScript = async () => ["https://video-gia.dlmd.me/x", "https://example.com/bia.jpg"];
    const draft = await videoDraft();
    expect((await send(draft.id)).statusCode).toBe(502);
    expect(await stored(draft.id)).toEqual({ status: "failed", error: "upload_unknown_host" });
    expect(client.sent).toEqual([]);
  });

  it("tells a refused send apart from a failed upload", async () => {
    const cases = [[Object.assign(new Error("x"), { code: 114 }), "send_failed", "zalo_114"], [new Error("Unable to get voice content: https://bi-mat"), "upload_failed", "upload_unreadable"]] as const;
    for (const [error, api, code] of cases) {
      client.sendScript = async () => { throw error; };
      const response = await send((await voiceDraft()).id);
      expect(response.statusCode).toBe(502);
      expect(response.json<Failure>()).toMatchObject({ error: { code: api }, item: { status: "failed", error: code } });
    }
    expect(client.sent).toHaveLength(2);
  });

  it("does not send when sending is turned off or the draft is rejected during the upload", async () => {
    client.uploadScript = async () => { vi.stubEnv("SEND_MODE", "off"); return ["https://file-gia.dlfl.vn/a"]; };
    const first = await voiceDraft();
    expect((await send(first.id)).statusCode).toBe(502);
    expect(await stored(first.id)).toEqual({ status: "failed", error: "upload_send_disabled" });

    vi.stubEnv("SEND_MODE", "approve");
    const second = await voiceDraft();
    client.uploadScript = async () => {
      expect((await call("POST", `/v1/outbox/${second.id}/reject`)).statusCode).toBe(200);
      return ["https://file-gia.dlfl.vn/a"];
    };
    expect((await send(second.id)).json<Failure>().error.code).toBe("invalid_state");
    expect(await stored(second.id)).toEqual({ status: "rejected", error: null });
    expect(client.sent).toEqual([]);
  });

  it("gives up on an upload that never ends, and never sends even if it ends later", async () => {
    const draft = await voiceDraft();
    const service = new OutboxService(database.pool, () => client, { SEND_MODE: "approve" });
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    let finish: (urls: string[]) => void = () => undefined;
    client.uploadScript = () => { reach(); return new Promise((resolve) => { finish = resolve; }); };
    const sending = service.send(draft.id, "bot").catch((caught: unknown) => caught);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await reached;
      vi.advanceTimersByTime(120_999);
      expect(await stored(draft.id)).toMatchObject({ status: "approved" });
      vi.advanceTimersByTime(1);
      const error = await sending;
      expect(error).toBeInstanceOf(OutboxSendFailedError);
      expect((error as OutboxSendFailedError).nothingSent).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    finish(["https://file-gia.dlfl.vn/muon"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await stored(draft.id)).toEqual({ status: "failed", error: "upload_timeout" });
    expect(client.sent).toEqual([]);
  });

  it("waits only 30 seconds for the send itself, then marks timeout_unknown", async () => {
    const draft = await voiceDraft();
    const service = new OutboxService(database.pool, () => client, { SEND_MODE: "approve" });
    let reach: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    client.sendScript = () => { reach(); return new Promise(() => undefined); };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sending = service.send(draft.id, "bot").catch((caught: unknown) => caught);
      await reached;
      vi.advanceTimersByTime(30_000);
      expect((await sending as OutboxSendFailedError).nothingSent).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(await stored(draft.id)).toEqual({ status: "failed", error: "timeout_unknown" });
  });
});
