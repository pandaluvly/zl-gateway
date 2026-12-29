// API nháp tin (spec 2026-12-17 §4.2, tệp kèm: spec 2026-12-18 §3). Cần key có `can_draft`; thread ngoài phạm vi key trả 404 như mọi route khác.
// File API DUY NHẤT dùng module outbox (test/read-only-source.test.ts).
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { open, readFile, rm } from "node:fs/promises";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import {
  FILE_LIMITS, type FileLimits, type NewOutboxFile, OutboxDisabledError, OutboxStorageFullError, OutboxEmptyError, OutboxFileExpiredError, OutboxFileLimitError, OutboxFileNotFoundError,
  OutboxFileSlotError, OutboxInvalidOptionsError, OutboxMissingFileError, OutboxNoRecentIncomingError, OutboxQuoteGoneError, OutboxRateLimitError, OutboxSendFailedError, OutboxService, OutboxStateError, OutboxUnavailableError,
  type OutboxKind, type OutboxOptions, type OutboxSource, type OutboxStatus,
} from "../outbox/index.js";
import type { ZaloClient } from "../zalo/client.js";
import { checkDraftOptions, DRAFT_KINDS, optionsSchema } from "./draftOptions.js";
import { ApiError, notFound } from "./errors.js";
import { checkMediaUpload, checkUpload, FileTypeError, MAX_FILENAME, needsWholeFile, validFilename, type ZaloFileRules } from "./fileTypes.js";
import type { ApiKey } from "./keys.js";
import { inScope } from "./scope.js";

const STATUSES = ["draft", "approved", "sent", "rejected", "failed"] as const;
const SOURCES = ["llm", "manual"] as const;
const OUTBOX_ID = /^\d{1,18}$/;
export const MAX_TEXT = 2000;
/** Thân JSON của route tải tệp lên: vừa base64 của file 20 MB (≈ 26,7 MB) cộng tên và loại. Route khác giữ 64 KB. */
export const FILE_BODY_LIMIT = 28 * 1024 * 1024;
const MAX_BASE64 = Math.ceil(FILE_LIMITS.maxFileBytes / 3) * 4;
const CLEANUP_INTERVAL_MS = 60 * 60_000;

const threadId = { type: "string", minLength: 1, maxLength: 200 } as const;
// Chữ được rỗng (nháp chỉ có file); gửi khi rỗng và không file thì 400 empty_message.
const draftText = { type: "string", minLength: 0, maxLength: MAX_TEXT } as const;
const empty = { type: "object", additionalProperties: false, properties: {}, required: [] } as const;

export const createBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["thread_id", "text", "source"],
  properties: {
    thread_id: threadId, text: draftText, source: { type: "string", enum: [...SOURCES] },
    kind: { type: "string", enum: [...DRAFT_KINDS], default: "message" },
    options: optionsSchema,
  },
} as const;

export const listQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: [...STATUSES] },
    thread_id: threadId,
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
  },
  required: [],
} as const;

export const patchBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["text"],
  properties: { text: draftText, options: optionsSchema },
} as const;

export const fileBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["filename", "media_type", "data_base64"],
  properties: {
    filename: { type: "string", minLength: 1, maxLength: MAX_FILENAME },
    media_type: { type: "string", minLength: 1, maxLength: 200 },
    // Trần thật là cỡ file sau khi giải mã (20 MB); để base64 dài hơn một chút thì 413 file_too_large chứ không 400.
    data_base64: { type: "string", minLength: 1, maxLength: MAX_BASE64 + 4 },
  },
} as const;

export const sendBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["confirm"],
  properties: { confirm: { type: "boolean", enum: [true] } },
} as const;

// `files`: metadata tệp kèm, không bao giờ có `data`.
const ITEM_COLUMNS = `o.id::text AS id, o.thread_id, t.name AS thread_name, t.type AS thread_type, o.kind, o.options, o.text, o.source, o.status,
  o.zalo_msg_ids, o.created_by, o.approved_by, o.approved_at, o.sent_at, o.error, o.created_at,
  coalesce((SELECT json_agg(json_build_object('id', f.id::text, 'kind', f.kind, 'filename', f.filename, 'media_type', f.media_type,
    'size', f.size, 'width', f.width, 'height', f.height) ORDER BY f.id) FROM outbox_files f WHERE f.outbox_id = o.id), '[]'::json) AS files`;

/** Bỏ khoảng trắng đầu cuối; được rỗng. Độ dài tính trên chuỗi gốc (schema) nên chuỗi đã bỏ không dài hơn. */
const cleanText = (text: string): string => text.trim();

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** base64 chuẩn (không xuống dòng, có padding); sai ⇒ 400 invalid_base64. Buffer.from tự bỏ qua ký tự lạ nên phải kiểm trước. */
function decodeBase64(value: string): Buffer {
  if (value.length % 4 !== 0 || !BASE64.test(value)) throw new ApiError(400, "invalid_base64", "data_base64 is not valid base64");
  return Buffer.from(value, "base64");
}

export type ZaloClientSource = () => ZaloClient | null;
export type OutboxRouteOptions = Readonly<{ filesDir?: string }>;

const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);

/** Lỗi trần tệp kèm ⇒ lỗi API, nói rõ trần đang áp dụng. */
function limitError(error: OutboxFileLimitError, limits: FileLimits): ApiError {
  if (error.limit === "count") return new ApiError(409, "too_many_files", `A draft can have at most ${limits.perDraft} files`);
  if (error.limit === "total") return new ApiError(413, "draft_too_large", `Files of a draft must total at most ${mb(limits.maxTotalBytes)} MB`);
  return new ApiError(413, "file_too_large", `A file must be at most ${mb(limits.maxFileBytes)} MB`);
}

/** Nháp voice, video chỉ có chỗ cho đúng file của nó. */
const slotError = (error: OutboxFileSlotError): ApiError => new ApiError(409, "too_many_files", error.message);

/** Luật file của Zalo theo phiên đang chạy; không có phiên thì null (zca-js vẫn kiểm lại lúc gửi). */
const zaloRulesOf = (source: ZaloClientSource): ZaloFileRules | null => {
  try {
    return source()?.fileRules() ?? null;
  } catch {
    return null;
  }
};

/** Đếm byte, tính sha256, giữ lại phần đầu (để kiểm loại) khi byte chảy qua; quá trần thì báo lỗi ngay. */
/** Không có byte nào trong chừng này thì cắt lượt tải lên (client nhỏ giọt giữ socket và file tạm). */
export const UPLOAD_IDLE_MS = 30_000;
/** Số lượt tải lên thô cùng lúc. */
export const MAX_CONCURRENT_UPLOADS = 3;
/** Byte đầu đọc lại để kiểm loại khi không cần cả file. */
const HEAD_BYTES = 64 * 1024;

class UploadMeter extends Transform {
  size = 0;
  readonly hash = createHash("sha256");
  private timer: NodeJS.Timeout | undefined;
  constructor(private readonly maxBytes: number, private readonly idleMs: number) {
    super();
    this.arm();
  }
  private arm(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.destroy(new UploadIdleError()), this.idleMs);
    this.timer.unref?.();
  }
  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null, data?: Buffer) => void): void {
    this.arm();
    this.size += chunk.length;
    if (this.size > this.maxBytes) { done(new UploadTooLargeError()); return; }
    this.hash.update(chunk);
    done(null, chunk);
  }
  override _flush(done: (error?: Error | null) => void): void { clearTimeout(this.timer); done(); }
  override _destroy(error: Error | null, done: (error?: Error | null) => void): void { clearTimeout(this.timer); done(error); }
}
class UploadTooLargeError extends Error { override readonly name = "UploadTooLargeError"; }
class UploadIdleError extends Error { override readonly name = "UploadIdleError"; }

/** Lỗi do phía client (đứt, huỷ giữa chừng) chứ không phải do máy chủ. */
const isClientAbort = (error: unknown): boolean => {
  const code = errorCode(error);
  return code === "ERR_STREAM_PREMATURE_CLOSE" || code === "ECONNRESET" || code === "ECONNABORTED"
    || (error instanceof Error && (error.name === "AbortError" || error.message === "aborted"));
};

/** Đọc tối đa `limit` byte đầu của file. */
async function readHead(path: string, limit: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, limit, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

export function registerOutboxRoutes(
  v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, zaloClient: ZaloClientSource, options: OutboxRouteOptions = {},
): void {
  const service = new OutboxService(pool, zaloClient, process.env, options.filesDir ?? null);
  const limits = service.limits;
  let activeUploads = 0;

  // Dọn byte tệp kèm cũ (spec 2026-12-18 §3.5): lúc khởi động và mỗi giờ. Lỗi chỉ log.
  const cleanup = async (): Promise<void> => {
    try {
      const removed = await service.cleanupFiles();
      if (removed) logger.info("old outbox files cleared", { removed });
    } catch (error) {
      logger.warn("could not clear old outbox files", { code: errorCode(error) ?? null });
    }
  };
  let cleanupTimer: NodeJS.Timeout | undefined;
  v1.addHook("onReady", async () => {
    await cleanup();
    cleanupTimer = setInterval(() => void cleanup(), CLEANUP_INTERVAL_MS);
    cleanupTimer.unref();
  });
  v1.addHook("onClose", async () => { if (cleanupTimer) clearInterval(cleanupTimer); });

  // preValidation: key không có quyền nhận 403 trước cả khi body sai dạng.
  const preValidation = async (request: FastifyRequest): Promise<void> => {
    if (!keyOf(request).canDraft) throw new ApiError(403, "forbidden", "This key cannot use the outbox");
  };

  // Ajv của Fastify ép kiểu ("true" → true), nên xét body thô trước bước validate: chỉ đúng boolean true mới qua.
  const sendPreValidation = async (request: FastifyRequest): Promise<void> => {
    await preValidation(request);
    if ((request.body as { confirm?: unknown } | null | undefined)?.confirm !== true) {
      throw new ApiError(400, "invalid_request", "body must be {\"confirm\": true}");
    }
  };

  /** Một nháp trong phạm vi key; không có hoặc ngoài phạm vi đều 404. */
  const visibleItem = async (key: ApiKey, id: string) => {
    if (!OUTBOX_ID.test(id)) throw notFound();
    const params: unknown[] = [id];
    const result = await pool.query(
      `SELECT ${ITEM_COLUMNS} FROM outbox o JOIN threads t ON t.id = o.thread_id WHERE o.id = $1::bigint AND ${inScope(key.scope, "o.thread_id", params)}`,
      params,
    );
    const item = result.rows[0] as Record<string, unknown> | undefined;
    if (!item) throw notFound();
    return item;
  };

  v1.post<{ Body: { thread_id: string; text: string; source: Exclude<OutboxSource, "auto_rule">; kind: OutboxKind; options?: OutboxOptions } }>(
    "/outbox",
    { preValidation, schema: { body: createBodySchema } },
    async (request, reply) => {
      const key = keyOf(request);
      const { thread_id: thread, source, kind } = request.body;
      const params: unknown[] = [thread];
      const visible = await pool.query<{ id: string; type: "group" | "user" }>(
        `SELECT t.id, t.type FROM threads t WHERE t.id = $1 AND ${inScope(key.scope, "t.id", params)}`, params);
      const row = visible.rows[0];
      if (!row) throw notFound();
      const checked = await checkDraftOptions(pool, key, row, kind, cleanText(request.body.text), request.body.options ?? {});
      const created = await service.createDraft(thread, checked.text, source, key.name, kind, checked.options);
      request.rowsReturned = 1;
      return reply.code(201).send(await visibleItem(key, created.id));
    },
  );

  v1.get<{ Querystring: { status?: OutboxStatus; thread_id?: string; limit: number } }>(
    "/outbox",
    { preValidation, schema: { querystring: listQuerySchema } },
    async (request) => {
      const { status, thread_id: thread, limit } = request.query;
      const params: unknown[] = [];
      const where = [inScope(keyOf(request).scope, "o.thread_id", params)];
      if (status) where.push(`o.status = $${params.push(status)}`);
      if (thread) where.push(`o.thread_id = $${params.push(thread)}`);
      const result = await pool.query(
        `SELECT ${ITEM_COLUMNS} FROM outbox o JOIN threads t ON t.id = o.thread_id
         WHERE ${where.join(" AND ")} ORDER BY o.created_at DESC, o.id DESC LIMIT $${params.push(limit)}`,
        params,
      );
      request.rowsReturned = result.rows.length;
      return { data: result.rows };
    },
  );

  v1.get<{ Params: { id: string } }>("/outbox/:id", { preValidation, schema: { querystring: empty } }, async (request) => {
    const item = await visibleItem(keyOf(request), request.params.id);
    request.rowsReturned = 1;
    return item;
  });

  v1.patch<{ Params: { id: string }; Body: { text: string; options?: OutboxOptions } }>(
    "/outbox/:id",
    { preValidation, schema: { body: patchBodySchema } },
    async (request) => {
      const key = keyOf(request);
      const { id } = request.params;
      const item = await visibleItem(key, id);
      const kind = item.kind as OutboxKind;
      if (kind === "forward") throw new ApiError(409, "invalid_state", "A forward draft carries the original text and cannot be edited; reject it and make a new one");
      // Chữ đổi thì vị trí @tên và định dạng cũ phải kiểm lại theo chữ mới.
      const checked = await checkDraftOptions(pool, key, { id: item.thread_id as string, type: item.thread_type as "group" | "user" }, kind,
        cleanText(request.body.text), request.body.options ?? (item.options as OutboxOptions));
      try {
        await service.updateText(id, checked.text, checked.options);
      } catch (error) {
        if (error instanceof OutboxStateError) throw new ApiError(409, "invalid_state", "Only a draft can be edited");
        throw error;
      }
      request.rowsReturned = 1;
      return visibleItem(key, id);
    },
  );

  v1.post<{ Params: { id: string } }>("/outbox/:id/reject", { preValidation, schema: { querystring: empty } }, async (request) => {
    const key = keyOf(request);
    const { id } = request.params;
    await visibleItem(key, id);
    try {
      await service.reject(id);
    } catch (error) {
      if (error instanceof OutboxStateError) throw new ApiError(409, "invalid_state", "Only a draft or an approved item can be rejected");
      throw error;
    }
    request.rowsReturned = 1;
    return visibleItem(key, id);
  });

  v1.post<{ Params: { id: string }; Body: { confirm: true } }>(
    "/outbox/:id/send",
    { preValidation: sendPreValidation, schema: { body: sendBodySchema } },
    async (request, reply) => {
      const key = keyOf(request);
      const { id } = request.params;
      await visibleItem(key, id);
      try {
        await service.send(id, key.name);
      } catch (error) {
        if (error instanceof OutboxDisabledError) throw new ApiError(409, "send_disabled", "Sending is turned off; the draft is unchanged");
        if (error instanceof OutboxStateError) throw new ApiError(409, "invalid_state", "Only a draft can be sent");
        if (error instanceof OutboxEmptyError) throw new ApiError(400, "empty_message", "The draft has no text and no file; it is unchanged");
        if (error instanceof OutboxMissingFileError) throw new ApiError(409, "missing_file", error.message);
        if (error instanceof OutboxFileExpiredError) throw new ApiError(409, "file_expired", error.message);
        if (error instanceof OutboxQuoteGoneError) throw new ApiError(409, "quote_gone", error.message);
        if (error instanceof OutboxInvalidOptionsError) throw new ApiError(409, "invalid_options", error.message);
        if (error instanceof OutboxNoRecentIncomingError) throw new ApiError(409, "no_recent_incoming", error.message);
        if (error instanceof OutboxRateLimitError) throw new ApiError(429, "rate_limited", error.message);
        if (error instanceof OutboxUnavailableError) throw new ApiError(503, "zalo_unavailable", error.message);
        if (error instanceof OutboxSendFailedError) {
          // Tách hai trường hợp: chắc chắn chưa có gì tới người nhận, và Zalo không nhận hay không rõ kết quả.
          if (error.nothingSent) {
            return reply.code(502).send({ error: { code: "upload_failed", message: "The file could not be uploaded to Zalo; nothing was sent" }, item: await visibleItem(key, id) });
          }
          return reply.code(502).send({ error: { code: "send_failed", message: "Zalo did not accept the message" }, item: await visibleItem(key, id) });
        }
        throw error;
      }
      request.rowsReturned = 1;
      return visibleItem(key, id);
    },
  );

  v1.post<{ Params: { id: string }; Body: { filename: string; media_type: string; data_base64: string } }>(
    "/outbox/:id/files",
    { preValidation, bodyLimit: FILE_BODY_LIMIT, schema: { body: fileBodySchema } },
    async (request, reply) => {
      const key = keyOf(request);
      const { id } = request.params;
      const item = await visibleItem(key, id);
      // Kiểm trạng thái trước khi giải mã 20 MB; service kiểm lại trong khoá.
      if (item.status !== "draft") throw new ApiError(409, "invalid_state", "Files can only be added to a draft");
      const { filename, media_type: mediaType } = request.body;
      if (!validFilename(filename)) {
        throw new ApiError(400, "invalid_request", `filename must be 1-${MAX_FILENAME} characters, without slashes or control characters`);
      }
      const bytes = decodeBase64(request.body.data_base64);
      if (bytes.length === 0) throw new ApiError(400, "invalid_request", "The file is empty");
      const maxBase64File = Math.min(limits.maxFileBytes, FILE_LIMITS.maxFileBytes);
      if (bytes.length > maxBase64File) {
        throw new ApiError(413, "file_too_large", `A file sent as base64 must be at most ${mb(maxBase64File)} MB; use PUT /v1/outbox/{id}/files?filename=… for larger files`);
      }
      const file = await addChecked(id, item.kind as OutboxKind, filename, mediaType, { bytes }, bytes, key.name);
      request.rowsReturned = 1;
      return reply.code(201).send(file);
    },
  );

  /** Kiểm loại rồi thêm vào nháp; lỗi đổi sang lỗi API. `content` là toàn bộ byte để kiểm (zip cần cả file). */
  const addChecked = async (id: string, kind: OutboxKind, filename: string, mediaType: string, source: { bytes: Buffer } | { staged: { path: string; size: number; sha256: string } }, content: Buffer, createdBy: string) => {
    let checked;
    try {
      const rules = zaloRulesOf(zaloClient);
      checked = kind === "voice" || kind === "video" ? checkMediaUpload(kind, filename, content, rules) : checkUpload(filename, mediaType, content, rules);
    } catch (error) {
      if (error instanceof FileTypeError) throw new ApiError(415, "unsupported_media_type", error.message);
      throw error;
    }
    const zaloMax = zaloRulesOf(zaloClient)?.maxFileBytes ?? null;
    const size = "bytes" in source ? source.bytes.length : source.staged.size;
    if (zaloMax !== null && size > zaloMax) throw new ApiError(413, "file_too_large", `Zalo accepts files of at most ${mb(zaloMax)} MB`);
    try {
      return await service.addFile(id, { ...checked, filename, ...source } as NewOutboxFile, createdBy);
    } catch (error) {
      if (error instanceof OutboxStateError) throw new ApiError(409, "invalid_state", "Files can only be added to a draft");
      if (error instanceof OutboxFileLimitError) throw limitError(error, limits);
      if (error instanceof OutboxFileSlotError) throw slotError(error);
      throw error;
    }
  };

  // Tải lên thô (spec 2026-12-21 §2.2): thân request là byte của file, không base64. Cần Content-Length.
  // Byte chảy thẳng ra file tạm trên đĩa (có OUTBOX_FILES_DIR), không đệm cả file; không có thư mục thì đệm trong bộ nhớ
  // với trần nhỏ như route base64. Plugin con riêng: bỏ mọi bộ đọc thân mặc định (JSON…), nhận mọi Content-Type dạng luồng.
  void v1.register(async (raw) => {
    // Trả lỗi khi chưa đọc thân: đóng kết nối thay vì đọc bỏ hết thân (có thể rất lớn, hay không bao giờ hết).
    raw.addHook("onSend", async (_request, reply) => {
      if (reply.statusCode >= 400) void reply.header("connection", "close");
    });
    raw.removeAllContentTypeParsers();
    raw.addContentTypeParser("*", (_request, payload, done) => done(null, payload));
    raw.put<{ Params: { id: string }; Querystring: { filename: string } }>(
      "/outbox/:id/files",
      {
        preValidation,
        schema: { querystring: { type: "object", additionalProperties: false, required: ["filename"], properties: { filename: { type: "string", minLength: 1, maxLength: MAX_FILENAME } } } },
      },
      async (request, reply) => {
        const key = keyOf(request);
        const { id } = request.params;
        const { filename } = request.query;
        const body = request.body as Readable | undefined;
        const item = await visibleItem(key, id);
        if (item.status !== "draft") throw new ApiError(409, "invalid_state", "Files can only be added to a draft");
        if (!validFilename(filename)) {
          throw new ApiError(400, "invalid_request", `filename must be 1-${MAX_FILENAME} characters, without slashes or control characters`);
        }
        const lengthHeader = request.headers["content-length"];
        if (lengthHeader === undefined || !/^\d+$/.test(lengthHeader)) throw new ApiError(411, "length_required", "Content-Length is required");
        const declared = Number(lengthHeader);
        if (declared === 0 || !body) throw new ApiError(400, "invalid_request", "The file is empty");
        // Mọi trần kiểm TRƯỚC khi nhận byte: nháp đầy hay file quá cỡ thì không tốn đĩa, băng thông.
        const zaloMax = zaloRulesOf(zaloClient)?.maxFileBytes ?? null;
        if (zaloMax !== null && declared > zaloMax) throw new ApiError(413, "file_too_large", `Zalo accepts files of at most ${mb(zaloMax)} MB`);
        try {
          await service.checkRoom(id, declared);
        } catch (error) {
          if (error instanceof OutboxStateError) throw new ApiError(409, "invalid_state", "Files can only be added to a draft");
          if (error instanceof OutboxFileLimitError) throw limitError(error, limits);
          if (error instanceof OutboxFileSlotError) throw slotError(error);
          if (error instanceof OutboxStorageFullError) throw new ApiError(507, "storage_full", "The gateway has no room for more files; remove old drafts or try later");
          throw error;
        }
        if (activeUploads >= MAX_CONCURRENT_UPLOADS) throw new ApiError(429, "upload_busy", "Too many uploads at once; try again shortly");
        const mediaType = String(request.headers["content-type"] ?? "application/octet-stream");

        activeUploads += 1;
        const meter = new UploadMeter(limits.maxFileBytes, UPLOAD_IDLE_MS);
        const stagedPath = await service.stagingPath().catch((error: unknown) => { activeUploads -= 1; throw error; });
        let source: { bytes: Buffer } | { staged: { path: string; size: number; sha256: string } };
        let content: Buffer;
        try {
          try {
            if (stagedPath) {
              await pipeline(body, meter, createWriteStream(stagedPath, { mode: 0o600, flags: "wx" }));
              source = { staged: { path: stagedPath, size: meter.size, sha256: meter.hash.digest("hex") } };
            } else {
              const parts: Buffer[] = [];
              meter.on("data", (chunk: Buffer) => parts.push(chunk));
              await pipeline(body, meter);
              content = Buffer.concat(parts);
              source = { bytes: content };
            }
          } catch (error) {
            if (error instanceof UploadTooLargeError) throw new ApiError(413, "file_too_large", `A file must be at most ${mb(limits.maxFileBytes)} MB`);
            if (error instanceof UploadIdleError) throw new ApiError(408, "upload_timeout", `No bytes arrived for ${UPLOAD_IDLE_MS / 1000} seconds`);
            if (isClientAbort(error)) throw new ApiError(400, "upload_incomplete", "The upload ended before all bytes arrived");
            logger.warn("outbox upload failed", { code: errorCode(error) ?? null });
            throw error;
          }
          if (meter.size !== declared) throw new ApiError(400, "upload_incomplete", "The body length does not match Content-Length");
          if ("staged" in source) {
            // Kiểm loại chỉ cần phần đầu; zip, OLE, chữ mới cần cả file (tối đa 100 MB, chỉ các loại đó).
            const head = await readHead(source.staged.path, HEAD_BYTES);
            content = needsWholeFile(filename, head) ? await readFile(source.staged.path) : head;
          }
          const file = await addChecked(id, item.kind as OutboxKind, filename, mediaType, source, content!, key.name);
          request.rowsReturned = 1;
          return await reply.code(201).send(file);
        } finally {
          activeUploads -= 1;
          if (stagedPath) await rm(stagedPath, { force: true }).catch(() => undefined);
        }
      },
    );
  });

  v1.delete<{ Params: { id: string; file_id: string } }>(
    "/outbox/:id/files/:file_id",
    { preValidation, schema: { querystring: empty } },
    async (request, reply) => {
      const { id, file_id: fileId } = request.params;
      await visibleItem(keyOf(request), id);
      if (!OUTBOX_ID.test(fileId)) throw notFound();
      try {
        await service.removeFile(id, fileId);
      } catch (error) {
        if (error instanceof OutboxStateError) throw new ApiError(409, "invalid_state", "Files can only be removed from a draft");
        if (error instanceof OutboxFileNotFoundError) throw notFound();
        throw error;
      }
      return reply.code(204).send();
    },
  );
}
