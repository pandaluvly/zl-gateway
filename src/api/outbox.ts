// API nháp tin (spec 2026-12-17 §4.2, tệp kèm: spec 2026-12-18 §3). Cần key có `can_draft`; thread ngoài phạm vi key trả 404 như mọi route khác.
// File API DUY NHẤT dùng module outbox (test/read-only-source.test.ts).
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import {
  FILE_LIMITS, OutboxDisabledError, OutboxEmptyError, OutboxFileExpiredError, OutboxFileLimitError, OutboxFileNotFoundError,
  OutboxNoRecentIncomingError, OutboxRateLimitError, OutboxSendFailedError, OutboxService, OutboxStateError, OutboxUnavailableError,
  type OutboxSource, type OutboxStatus,
} from "../outbox/index.js";
import type { ZaloClient } from "../zalo/client.js";
import { ApiError, notFound } from "./errors.js";
import { checkFile, FileTypeError, MAX_FILENAME, MEDIA_TYPES, validFilename } from "./fileTypes.js";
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
  properties: { thread_id: threadId, text: draftText, source: { type: "string", enum: [...SOURCES] } },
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
  properties: { text: draftText },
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
const ITEM_COLUMNS = `o.id::text AS id, o.thread_id, t.name AS thread_name, t.type AS thread_type, o.text, o.source, o.status,
  o.created_by, o.approved_by, o.approved_at, o.sent_at, o.error, o.created_at,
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

export function registerOutboxRoutes(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, zaloClient: ZaloClientSource): void {
  const service = new OutboxService(pool, zaloClient);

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

  v1.post<{ Body: { thread_id: string; text: string; source: Exclude<OutboxSource, "auto_rule"> } }>(
    "/outbox",
    { preValidation, schema: { body: createBodySchema } },
    async (request, reply) => {
      const key = keyOf(request);
      const { thread_id: thread, source } = request.body;
      const text = cleanText(request.body.text);
      const params: unknown[] = [thread];
      const visible = await pool.query(`SELECT t.id FROM threads t WHERE t.id = $1 AND ${inScope(key.scope, "t.id", params)}`, params);
      if (visible.rows.length === 0) throw notFound();
      const created = await service.createDraft(thread, text, source, key.name);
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

  v1.patch<{ Params: { id: string }; Body: { text: string } }>(
    "/outbox/:id",
    { preValidation, schema: { body: patchBodySchema } },
    async (request) => {
      const key = keyOf(request);
      const { id } = request.params;
      await visibleItem(key, id);
      const text = cleanText(request.body.text);
      try {
        await service.updateText(id, text);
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
        if (error instanceof OutboxFileExpiredError) throw new ApiError(409, "file_expired", error.message);
        if (error instanceof OutboxNoRecentIncomingError) throw new ApiError(409, "no_recent_incoming", error.message);
        if (error instanceof OutboxRateLimitError) throw new ApiError(429, "rate_limited", error.message);
        if (error instanceof OutboxUnavailableError) throw new ApiError(503, "zalo_unavailable", error.message);
        if (error instanceof OutboxSendFailedError) {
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
      if (bytes.length > FILE_LIMITS.maxFileBytes) throw new ApiError(413, "file_too_large", `A file must be at most ${FILE_LIMITS.maxFileBytes / 1024 / 1024} MB`);
      let checked;
      try {
        checked = checkFile(filename, mediaType, bytes);
      } catch (error) {
        if (error instanceof FileTypeError) throw new ApiError(415, "unsupported_media_type", `${error.message}; accepted: ${MEDIA_TYPES.join(", ")}`);
        throw error;
      }
      try {
        const file = await service.addFile(id, { ...checked, filename, bytes }, key.name);
        request.rowsReturned = 1;
        return reply.code(201).send(file);
      } catch (error) {
        if (error instanceof OutboxStateError) throw new ApiError(409, "invalid_state", "Files can only be added to a draft");
        if (error instanceof OutboxFileLimitError) {
          if (error.limit === "count") throw new ApiError(409, "too_many_files", `A draft can have at most ${FILE_LIMITS.perDraft} files`);
          if (error.limit === "total") throw new ApiError(413, "draft_too_large", `Files of a draft must total at most ${FILE_LIMITS.maxTotalBytes / 1024 / 1024} MB`);
          throw new ApiError(413, "file_too_large", `A file must be at most ${FILE_LIMITS.maxFileBytes / 1024 / 1024} MB`);
        }
        throw error;
      }
    },
  );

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
