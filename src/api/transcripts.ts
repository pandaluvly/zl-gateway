// Chữ máy nghe được từ tin thoại (spec 2026-12-27 tin thoại thành chữ): app nhận giọng nói hỏi việc, tải file bằng
// GET /v1/messages/{msg_id}/file rồi ghi kết quả. Log không có chữ của tin.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { logger } from "../logger.js";
import { ApiError, notFound } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { withFile } from "./messageFile.js";

export const MAX_ATTEMPTS = 3;
export const TRANSCRIPT_MAX = 20_000;
const MSG_ID = /^\d{1,30}$/;

const putBody = {
  type: "object",
  additionalProperties: false,
  // Đúng một trong hai: nghe được, hoặc mã lỗi ngắn.
  oneOf: [{ required: ["text"] }, { required: ["error"] }],
  properties: { text: { type: "string", maxLength: TRANSCRIPT_MAX }, error: { type: "string", pattern: "^[a-z_]{1,40}$" } },
} as const;

export function registerTranscriptRoutes(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey): void {
  const mayTranscribe = async (request: FastifyRequest): Promise<void> => {
    const key = keyOf(request);
    if (!key.canTranscribe || !key.scope.all) throw new ApiError(403, "forbidden", "This action needs an all-scope key with the transcribe permission");
  };

  v1.get<{ Querystring: { limit: number } }>(
    "/transcripts/pending",
    { preValidation: mayTranscribe, schema: { querystring: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 50, default: 10 } } } } },
    async (request) => {
      const found = await pool.query<{ msg_id: string; type: string | null; attachment: unknown; recalled_at: unknown }>(
        `SELECT m.msg_id, m.msg_type AS type, m.attachment, m.recalled_at FROM messages m LEFT JOIN message_transcripts t ON t.msg_id = m.msg_id
         WHERE m.ts > now() - interval '7 days' AND m.msg_type = 'chat.voice' AND m.recalled_at IS NULL
           AND (t.msg_id IS NULL OR (t.status = 'failed' AND t.attempts < $1 AND t.updated_at < now() - interval '10 minutes'))
         ORDER BY m.ts DESC, m.id DESC LIMIT $2`, [MAX_ATTEMPTS, request.query.limit]);
      request.rowsReturned = found.rows.length;
      // Số giây để app bỏ qua tin quá dài mà không phải tải.
      return { data: found.rows.map((row) => ({ msg_id: row.msg_id, duration: withFile(row).file?.duration ?? null })) };
    },
  );

  v1.put<{ Params: { msg_id: string }; Body: { text?: string; error?: string } }>(
    "/messages/:msg_id/transcript",
    { preValidation: mayTranscribe, bodyLimit: 256 * 1024, schema: { body: putBody } },
    async (request, reply) => {
      const { msg_id: msgId } = request.params;
      if (!MSG_ID.test(msgId)) throw notFound();
      const text = request.body.text === undefined ? null : request.body.text.replaceAll("\0", "").trim();
      // Lần hỏng tới sau không xoá được chữ đã nghe xong. Tin đã thu hồi hay không phải tin thoại thì không ghi;
      // FOR SHARE để lần thu hồi tới cùng lúc phải đợi, rồi xoá đúng dòng vừa ghi.
      const saved = await pool.query(
        `INSERT INTO message_transcripts (msg_id, status, text, error, attempts)
         SELECT m.msg_id, CASE WHEN $2::text IS NULL THEN 'failed' ELSE 'done' END, $2, $3, CASE WHEN $2::text IS NULL THEN 1 ELSE 0 END
         FROM messages m WHERE m.msg_id = $1 AND m.msg_type = 'chat.voice' AND m.recalled_at IS NULL FOR SHARE OF m
         ON CONFLICT (msg_id) DO UPDATE SET
           status = CASE WHEN message_transcripts.status = 'done' AND EXCLUDED.status = 'failed' THEN 'done' ELSE EXCLUDED.status END,
           text = coalesce(EXCLUDED.text, message_transcripts.text),
           error = CASE WHEN message_transcripts.status = 'done' AND EXCLUDED.status = 'failed' THEN NULL ELSE EXCLUDED.error END,
           attempts = message_transcripts.attempts + EXCLUDED.attempts, updated_at = now()
         RETURNING msg_id`, [msgId, text, text === null ? request.body.error ?? null : null]);
      if (saved.rows.length === 0) throw notFound();
      logger.info("voice transcript", { msg_id: msgId, result: text === null ? request.body.error : "ok" });
      request.rowsReturned = 1;
      return reply.code(204).send();
    },
  );
}
