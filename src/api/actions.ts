// API hàng chờ thao tác thường (spec 2026-12-22 Phần B, B3). Cần key có `can_draft` (bậc Thường như outbox).
// File API DUY NHẤT dùng module actions (test/read-only-source.test.ts). Tạo thao tác không đổi gì trên Zalo; chỉ `run` mới gọi Zalo.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ActionDisabledError, ActionFailedError, ActionRateLimitError, ActionService, ActionStateError, ActionTargetError, ActionUnavailableError,
  type ActionStatus,
} from "../actions/index.js";
import { ACTION_NAMES, isActionName, parseParams, scopeOf } from "../actions/catalog.js";
import type { ZaloClient } from "../zalo/client.js";
import { ApiError, notFound } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { inScope } from "./scope.js";

const ACTION_ID = /^\d{1,18}$/;
const STATUSES = ["draft", "approved", "done", "failed", "rejected"] as const;
const threadId = { type: "string", minLength: 1, maxLength: 200 } as const;
const empty = { type: "object", additionalProperties: false, properties: {}, required: [] } as const;

export const actionCreateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ACTION_NAMES },
    thread_id: threadId,
    // Kiểm theo từng loại trong src/actions/catalog.ts.
    params: { type: "object" },
  },
} as const;

export const actionListSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: [...STATUSES] },
    thread_id: threadId,
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
  },
  required: [],
} as const;

const runSchema = { type: "object", additionalProperties: false, required: ["confirm"], properties: { confirm: { type: "boolean", enum: [true] } } } as const;

const COLUMNS = `a.id::text AS id, a.thread_id, t.name AS thread_name, t.type AS thread_type, a.action, a.params, a.status,
  a.created_by, a.approved_by, a.approved_at, a.done_at, a.result, a.error, a.created_at`;

/** Thao tác cả tài khoản (thread rỗng) chỉ hiện cho key phạm vi tất cả; thao tác của cuộc chat theo phạm vi key. */
const visible = (key: ApiKey, params: unknown[]): string =>
  key.scope.all ? "true" : `(a.thread_id IS NOT NULL AND ${inScope(key.scope, "a.thread_id", params)})`;

export function registerActionRoutes(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, zaloClient: () => ZaloClient | null): void {
  const service = new ActionService(pool, zaloClient);

  const preValidation = async (request: FastifyRequest): Promise<void> => {
    if (!keyOf(request).canDraft) throw new ApiError(403, "forbidden", "This key cannot use Zalo actions");
  };
  // Ajv ép kiểu ("true" → true): chỉ đúng boolean true mới qua.
  const runPreValidation = async (request: FastifyRequest): Promise<void> => {
    await preValidation(request);
    if ((request.body as { confirm?: unknown } | null | undefined)?.confirm !== true) {
      throw new ApiError(400, "invalid_request", "body must be {\"confirm\": true}");
    }
  };

  const visibleItem = async (key: ApiKey, id: string) => {
    if (!ACTION_ID.test(id)) throw notFound();
    const params: unknown[] = [id];
    const result = await pool.query(
      `SELECT ${COLUMNS} FROM zalo_actions a LEFT JOIN threads t ON t.id = a.thread_id WHERE a.id = $1::bigint AND ${visible(key, params)}`, params);
    const item = result.rows[0] as Record<string, unknown> | undefined;
    if (!item) throw notFound();
    return item;
  };

  /** Tin trong cuộc chat (và cùng cuộc chat) của thao tác; không có hay đã thu hồi: 400 như nhau. */
  const requireMessage = async (thread: string, msgId: unknown, what: string, extra = ""): Promise<void> => {
    const found = await pool.query(`SELECT 1 FROM messages m WHERE m.msg_id = $1 AND m.thread_id = $2 AND m.recalled_at IS NULL ${extra}`, [msgId, thread]);
    if (found.rows.length === 0) throw new ApiError(400, "invalid_params", `${what} must be a message of this chat that is not recalled`);
  };

  v1.post<{ Body: { action: string; thread_id?: string; params?: Record<string, unknown> } }>(
    "/actions",
    { preValidation, schema: { body: actionCreateSchema } },
    async (request, reply) => {
      const key = keyOf(request);
      const { action, thread_id: thread } = request.body;
      if (!isActionName(action)) throw new ApiError(400, "invalid_request", "unknown action");
      const scope = scopeOf(action);
      if (scope === "account") {
        if (thread !== undefined) throw new ApiError(400, "invalid_params", `${action} is for the whole account; leave thread_id out`);
        if (!key.scope.all) throw new ApiError(403, "forbidden", "Only a key that sees every chat can change account settings");
      } else {
        if (thread === undefined) throw new ApiError(400, "invalid_params", `${action} needs thread_id`);
        const params: unknown[] = [thread];
        const found = await pool.query<{ type: "group" | "user" }>(`SELECT t.type FROM threads t WHERE t.id = $1 AND ${inScope(key.scope, "t.id", params)}`, params);
        const row = found.rows[0];
        if (!row) throw notFound();
        if (scope === "group" && row.type !== "group") throw new ApiError(400, "invalid_params", `${action} is only for groups`);
      }
      const parsed = parseParams(action, request.body.params);
      if (!parsed.ok) throw new ApiError(400, "invalid_params", parsed.reason);
      const p = parsed.params;
      // Thứ thao tác trỏ tới phải nằm trong chính cuộc chat; lúc chạy gateway đọc lại lần nữa.
      if (thread !== undefined) {
        if (typeof p.poll_msg_id === "string") await requireMessage(thread, p.poll_msg_id, "poll_msg_id", "AND m.msg_type = 'group.poll'");
        if (typeof p.msg_id === "string") await requireMessage(thread, p.msg_id, "msg_id", "AND m.cli_msg_id IS NOT NULL");
        if (typeof p.outbox_id === "string") {
          const sent = await pool.query("SELECT 1 FROM outbox WHERE id = $1::bigint AND thread_id = $2 AND status = 'sent' AND cardinality(zalo_msg_ids) > 0", [p.outbox_id, thread]);
          if (sent.rows.length === 0) throw new ApiError(400, "invalid_params", "outbox_id must be a sent draft of this chat");
        }
      }
      const created = await service.create(thread ?? null, action, p, key.name);
      request.rowsReturned = 1;
      return reply.code(201).send(await visibleItem(key, created.id));
    },
  );

  v1.get<{ Querystring: { status?: ActionStatus; thread_id?: string; limit: number } }>(
    "/actions",
    { preValidation, schema: { querystring: actionListSchema } },
    async (request) => {
      const { status, thread_id: thread, limit } = request.query;
      const params: unknown[] = [];
      const where = [visible(keyOf(request), params)];
      if (status) where.push(`a.status = $${params.push(status)}`);
      if (thread) where.push(`a.thread_id = $${params.push(thread)}`);
      const result = await pool.query(
        `SELECT ${COLUMNS} FROM zalo_actions a LEFT JOIN threads t ON t.id = a.thread_id
         WHERE ${where.join(" AND ")} ORDER BY a.created_at DESC, a.id DESC LIMIT $${params.push(limit)}`,
        params,
      );
      request.rowsReturned = result.rows.length;
      return { data: result.rows };
    },
  );

  v1.get<{ Params: { id: string } }>("/actions/:id", { preValidation, schema: { querystring: empty } }, async (request) => {
    const item = await visibleItem(keyOf(request), request.params.id);
    request.rowsReturned = 1;
    return item;
  });

  v1.post<{ Params: { id: string } }>("/actions/:id/reject", { preValidation, schema: { querystring: empty } }, async (request) => {
    const key = keyOf(request);
    const { id } = request.params;
    await visibleItem(key, id);
    try {
      await service.reject(id);
    } catch (error) {
      if (error instanceof ActionStateError) throw new ApiError(409, "invalid_state", "Only a draft action can be rejected");
      throw error;
    }
    request.rowsReturned = 1;
    return visibleItem(key, id);
  });

  v1.post<{ Params: { id: string }; Body: { confirm: true } }>(
    "/actions/:id/run",
    { preValidation: runPreValidation, schema: { body: runSchema } },
    async (request, reply) => {
      const key = keyOf(request);
      const { id } = request.params;
      await visibleItem(key, id);
      try {
        await service.run(id, key.name);
      } catch (error) {
        if (error instanceof ActionDisabledError) throw new ApiError(409, "send_disabled", "Zalo actions are turned off; the action is unchanged");
        if (error instanceof ActionStateError) throw new ApiError(409, "invalid_state", "Only a draft action can run");
        if (error instanceof ActionTargetError) throw new ApiError(409, "target_gone", error.message);
        if (error instanceof ActionRateLimitError) throw new ApiError(429, "rate_limited", error.message);
        if (error instanceof ActionUnavailableError) throw new ApiError(503, "zalo_unavailable", error.message);
        if (error instanceof ActionFailedError) {
          return reply.code(502).send({ error: { code: "action_failed", message: "Zalo did not accept the action" }, item: await visibleItem(key, id) });
        }
        throw error;
      }
      request.rowsReturned = 1;
      return visibleItem(key, id);
    },
  );
}
