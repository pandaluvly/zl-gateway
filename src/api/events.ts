// Sự kiện chung (spec 2026-12-17 §2): job phát qua POST /v1/events, bên ngoài kéo bằng GET /v1/events?after=
// hoặc nhận qua webhook đăng ký theo loại. Sự kiện chỉ chứa tóm tắt và mã tin, không chép nguyên tin (NĐ 13).
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import { ApiError, notFound } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { inScope, type ThreadScope } from "./scope.js";

/**
 * Loại sự kiện ghi vào bảng `api_events` (danh sách đóng, §2.2). Thêm loại mới = sửa bảng trong spec và hằng này.
 * `message.created` không nằm ở đây: gateway tự phát khi có tin, chỉ để đăng ký webhook, không ghi vào api_events.
 */
export const EVENT_TYPES = [
  "alert.urgent", "alert.quote", "alert.mention", "alert.waiting", "alert.appointment",
  "reply.draft",
  "digest.morning", "digest.evening", "digest.weekly",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const MESSAGE_CREATED = "message.created";
/** Loại đăng ký được cho webhook. */
export const WEBHOOK_EVENT_TYPES = [MESSAGE_CREATED, ...EVENT_TYPES] as const;

export const SEVERITIES = ["info", "warn", "urgent"] as const;
/** `data` tối đa 8 KB khi chuỗi hoá (tính byte UTF-8). */
export const MAX_DATA_BYTES = 8192;
export const RETENTION_DAYS = 30;
const CLEANUP_INTERVAL_MS = 60 * 60_000;

const EVENT_ID = /^\d{1,18}$/;

/** Cột trả ra cho API và thân webhook. Không trả key_id, dedupe_key. */
export const EVENT_COLUMNS = `e.id::text AS id, e.type, e.created_at, e.source, e.severity, e.thread_id, e.title, e.summary,
  e.msg_ids, e.draft_id::text AS draft_id, e.data`;

/**
 * Phạm vi của sự kiện: có thread ⇒ thread trong phạm vi key; không có thread ⇒ chỉ key `scope_all`.
 * Webhook dùng chung luật này (webhooks.ts).
 */
export function eventInScope(scope: ThreadScope, params: unknown[]): string {
  if (scope.all) return "TRUE";
  return `(e.thread_id IS NOT NULL AND ${inScope(scope, "e.thread_id", params)})`;
}

const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength }) as const;

export const createEventBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "source", "severity", "title"],
  properties: {
    type: { type: "string", enum: [...EVENT_TYPES] },
    source: { type: "string", pattern: "^[a-z0-9-]{1,40}$" },
    severity: { type: "string", enum: [...SEVERITIES] },
    title: text(200),
    summary: { type: "string", maxLength: 4000 },
    thread_id: text(200),
    msg_ids: { type: "array", maxItems: 50, items: text(200) },
    draft_id: { type: "string", pattern: "^\\d{1,18}$" },
    data: { type: "object" },
    dedupe_key: text(200),
  },
} as const;

export const listEventsQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    after: { type: "string", pattern: "^\\d{1,18}$" },
    types: { type: "string", minLength: 1, maxLength: 400 },
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
  },
  required: [],
} as const;

const empty = { type: "object", additionalProperties: false, properties: {}, required: [] } as const;

type NewEvent = {
  type: EventType; source: string; severity: (typeof SEVERITIES)[number]; title: string; summary?: string;
  thread_id?: string; msg_ids?: string[]; draft_id?: string; data?: Record<string, unknown>; dedupe_key?: string;
};

export type EventRouteOptions = Readonly<{
  /** Đẩy sự kiện mới cho webhook (không chặn phản hồi). */
  publishEvent: (id: string) => void;
  /** Đồng hồ cho lịch dọn (test thay được). */
  now: () => number;
}>;

/** `types=a,b` ⇒ mảng loại; loại lạ ⇒ 400. */
function parseTypes(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const types = [...new Set(value.split(",").map((item) => item.trim()).filter(Boolean))];
  const known = new Set<string>(EVENT_TYPES);
  if (types.length === 0 || types.some((type) => !known.has(type))) throw new ApiError(400, "invalid_request", "types must be a comma-separated list of event types");
  return types;
}

export function registerEventRoutes(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, options: EventRouteOptions): void {
  // Trong bộ nhớ: gateway chỉ chạy một tiến trình; restart thì lần ghi đầu dọn luôn.
  let lastCleanup = Number.NEGATIVE_INFINITY;

  // preValidation: key không có quyền nhận 403 trước cả khi body sai dạng (như outbox).
  const canEmit = async (request: FastifyRequest): Promise<void> => {
    if (!keyOf(request).canEmitEvents) throw new ApiError(403, "forbidden", "This key cannot emit events");
  };
  const canRead = async (request: FastifyRequest): Promise<void> => {
    if (!keyOf(request).canReadEvents) throw new ApiError(403, "forbidden", "This key cannot read events");
  };

  /** Xoá sự kiện cũ hơn 30 ngày, tối đa một lần mỗi giờ. Lỗi chỉ log: không làm hỏng lần ghi vừa xong. */
  const cleanup = async (): Promise<void> => {
    const now = options.now();
    if (now - lastCleanup < CLEANUP_INTERVAL_MS) return;
    lastCleanup = now;
    try {
      const result = await pool.query(`DELETE FROM api_events WHERE created_at < now() - make_interval(days => $1)`, [RETENTION_DAYS]);
      if (result.rowCount) logger.info("old events removed", { removed: result.rowCount });
    } catch (error) {
      logger.warn("could not remove old events", { code: errorCode(error) ?? null });
    }
  };

  v1.post<{ Body: NewEvent }>("/events", { preValidation: canEmit, schema: { body: createEventBodySchema } }, async (request, reply) => {
    const key = keyOf(request);
    const body = request.body;
    const data = body.data ?? {};
    if (Buffer.byteLength(JSON.stringify(data)) > MAX_DATA_BYTES) throw new ApiError(400, "invalid_request", `data must be at most ${MAX_DATA_BYTES} bytes as JSON`);
    if (body.draft_id !== undefined && body.thread_id === undefined) throw new ApiError(400, "invalid_request", "draft_id needs thread_id");

    if (body.thread_id !== undefined) {
      const params: unknown[] = [body.thread_id];
      const visible = await pool.query(`SELECT 1 FROM threads t WHERE t.id = $1 AND ${inScope(key.scope, "t.id", params)}`, params);
      if (visible.rows.length === 0) throw notFound();
    }
    if (body.draft_id !== undefined) {
      const draft = await pool.query("SELECT 1 FROM outbox o WHERE o.id = $1::bigint AND o.thread_id = $2", [body.draft_id, body.thread_id]);
      if (draft.rows.length === 0) throw notFound();
    }

    const inserted = await pool.query<{ id: string; created_at: Date }>(
      `INSERT INTO api_events (type,source,key_id,thread_id,severity,title,summary,msg_ids,draft_id,data,dedupe_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::bigint,$10,$11)
       ON CONFLICT (key_id, source, dedupe_key) DO NOTHING RETURNING id::text AS id, created_at`,
      [body.type, body.source, key.id, body.thread_id ?? null, body.severity, body.title, body.summary ?? null,
        body.msg_ids ?? [], body.draft_id ?? null, data, body.dedupe_key ?? null],
    );
    const created = inserted.rows[0];
    // Trùng (key, source, dedupe_key): trả sự kiện đã có, không phát lại.
    const existing = created ? undefined : (await pool.query<{ id: string; created_at: Date }>(
      "SELECT id::text AS id, created_at FROM api_events WHERE key_id = $3 AND source = $1 AND dedupe_key = $2",
      [body.source, body.dedupe_key, key.id],
    )).rows[0];
    await cleanup();
    request.rowsReturned = 1;
    if (created) {
      options.publishEvent(created.id);
      return reply.code(201).send(created);
    }
    // Bản trùng vừa bị xoá giữa hai câu lệnh (hiếm): báo lỗi tạm để job gửi lại.
    if (!existing) throw new ApiError(409, "conflict", "The duplicate event disappeared; retry");
    return reply.code(200).send(existing);
  });

  v1.get<{ Querystring: { after?: string; types?: string; limit: number } }>(
    "/events",
    { preValidation: canRead, schema: { querystring: listEventsQuerySchema } },
    async (request) => {
      const { after = "0", limit } = request.query;
      const types = parseTypes(request.query.types);
      const params: unknown[] = [after];
      const where = ["e.id > $1::bigint", eventInScope(keyOf(request).scope, params)];
      if (types) where.push(`e.type = ANY($${params.push(types)}::text[])`);
      const result = await pool.query<{ id: string }>(
        `SELECT ${EVENT_COLUMNS} FROM api_events e WHERE ${where.join(" AND ")} ORDER BY e.id LIMIT $${params.push(limit)}`,
        params,
      );
      request.rowsReturned = result.rows.length;
      // Không có gì mới thì giữ nguyên `after`, để bên kéo cứ gọi lại với next_after.
      return { events: result.rows, next_after: result.rows.at(-1)?.id ?? after };
    },
  );

  v1.get<{ Params: { id: string } }>("/events/:id", { preValidation: canRead, schema: { querystring: empty } }, async (request) => {
    const { id } = request.params;
    if (!EVENT_ID.test(id)) throw notFound();
    const params: unknown[] = [id];
    const result = await pool.query(`SELECT ${EVENT_COLUMNS} FROM api_events e WHERE e.id = $1::bigint AND ${eventInScope(keyOf(request).scope, params)}`, params);
    const event = result.rows[0] as object | undefined;
    if (!event) throw notFound();
    request.rowsReturned = 1;
    return event;
  });
}
