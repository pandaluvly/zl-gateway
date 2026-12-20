import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { cursorTimestampSql, decodeCursor, toPage } from "./cursor.js";
import { ApiError, notFound } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { inScope, tagScope } from "./scope.js";

const KINDS = ["task", "event"] as const;
const STATUSES = ["open", "done", "snoozed", "dismissed"] as const;
const DONE_BY = ["panda", "auto"] as const;
const SOURCES = ["zalo", "manual"] as const;
type Kind = (typeof KINDS)[number];
type Status = (typeof STATUSES)[number];
type Source = (typeof SOURCES)[number];

const TASK_CURSOR_ID = /^\d{1,18}$/;
const TASK_ID = /^\d{1,18}$/;
const MAX_ITEMS = 100;

const name = { type: "string", minLength: 1, maxLength: 200 } as const;
const cursor = { type: "string", minLength: 1, maxLength: 600 } as const;
const date = { type: "string", format: "date" } as const;
const time = { type: "string", format: "date-time" } as const;

export const listQuerySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", enum: [...STATUSES] },
    tag: name,
    kind: { type: "string", enum: [...KINDS] },
    source: { type: "string", enum: [...SOURCES] },
    limit: { type: "integer", minimum: 1, maximum: 500, default: 200 },
    cursor,
  },
  required: [],
} as const;

export const createBodySchema = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      minItems: 1,
      maxItems: MAX_ITEMS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "text", "fingerprint"],
        properties: {
          source: { type: "string", enum: [...SOURCES] },
          thread_id: name,
          kind: { type: "string", enum: [...KINDS] },
          text: name,
          fingerprint: name,
          due_date: date,
          event_start: time,
          event_end: time,
        },
      },
    },
  },
} as const;

export const patchBodySchema = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    status: { type: "string", enum: [...STATUSES] },
    snooze_until: date,
    calendar_event_id: { type: "string", minLength: 1, maxLength: 1024 },
    done_by: { type: "string", enum: [...DONE_BY] },
  },
} as const;

type NewTask = {
  source?: Source; thread_id?: string; kind: Kind; text: string; fingerprint: string;
  due_date?: string; event_start?: string; event_end?: string;
};
type TaskPatch = { status?: Status; snooze_until?: string; calendar_event_id?: string; done_by?: (typeof DONE_BY)[number] };

// Cột ngày đi qua to_char: node-pg đổi `date` thành Date theo múi giờ máy, làm lệch ngày.
const TASK_COLUMNS = `k.id::text AS id, k.thread_id, t.name AS thread_name, k.source, k.kind, k.text,
  to_char(k.due_date, 'YYYY-MM-DD') AS due_date, k.event_start, k.event_end, k.status,
  to_char(k.snooze_until, 'YYYY-MM-DD') AS snooze_until, k.done_by, k.calendar_event_id,
  k.created_at, k.updated_at, k.closed_at`;

const invalid = (message: string): ApiError => new ApiError(400, "invalid_request", message);

/** Chạy trong một transaction; lỗi nào cũng ROLLBACK nên một lô không bao giờ ghi dở. */
async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function checkNewTask(item: NewTask): void {
  // manual: không có thread; zalo (mặc định): bắt buộc có thread.
  if (item.source === "manual" && item.thread_id !== undefined) throw invalid("thread_id must not be set when source is manual");
  if (item.source !== "manual" && item.thread_id === undefined) throw invalid("thread_id is required unless source is manual");
  if (item.text.trim() === "" || item.fingerprint.trim() === "") throw invalid("text and fingerprint must not be blank");
  if (item.kind === "event" && item.event_start === undefined) throw invalid("event_start is required when kind is event");
  if (item.kind === "task" && (item.event_start !== undefined || item.event_end !== undefined)) throw invalid("event_start and event_end are only for kind event");
  if (item.event_end !== undefined && item.event_start !== undefined && Date.parse(item.event_end) < Date.parse(item.event_start)) {
    throw invalid("event_end must not be before event_start");
  }
}

export function registerTaskRoutes(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey): void {
  // preValidation: key không có quyền nhận 403 trước cả khi body sai dạng.
  const preValidation = async (request: FastifyRequest): Promise<void> => {
    if (!keyOf(request).canWriteTasks) throw new ApiError(403, "forbidden", "This key cannot use tasks");
  };
  // Đọc: quyền đọc riêng, hoặc quyền ghi (ghi luôn kèm đọc).
  const readPreValidation = async (request: FastifyRequest): Promise<void> => {
    const key = keyOf(request);
    if (!key.canReadTasks && !key.canWriteTasks) throw new ApiError(403, "forbidden", "This key cannot use tasks");
  };

  v1.get<{ Querystring: { status?: Status; tag?: string; kind?: Kind; source?: Source; limit: number; cursor?: string } }>(
    "/tasks",
    { preValidation: readPreValidation, schema: { querystring: listQuerySchema } },
    async (request) => {
      const { status, tag, kind, source, limit: size, cursor: raw } = request.query;
      const after = raw === undefined ? undefined : decodeCursor(raw, TASK_CURSOR_ID);
      if (after === null) throw new ApiError(400, "invalid_cursor", "Invalid cursor");
      const params: unknown[] = [];
      // Key có quyền đọc việc thấy cả việc manual (không có thread).
      const where = [`(k.thread_id IS NULL OR ${inScope(keyOf(request).scope, "k.thread_id", params)})`];
      // Nhãn là thuộc tính của thread: việc manual không khớp (inScope trên NULL không bao giờ đúng).
      if (tag) where.push(inScope(tagScope(tag), "k.thread_id", params));
      if (status) where.push(`k.status = $${params.push(status)}`);
      if (kind) where.push(`k.kind = $${params.push(kind)}`);
      if (source) where.push(`k.source = $${params.push(source)}`);
      if (after) where.push(`(k.created_at, k.id) > ($${params.push(after.ts)}::timestamptz, $${params.push(after.id)}::bigint)`);
      const result = await pool.query<{ cursor_ts: string; cursor_id: string }>(
        `SELECT ${TASK_COLUMNS}, ${cursorTimestampSql("k.created_at")} AS cursor_ts, k.id::text AS cursor_id
         FROM tasks k LEFT JOIN threads t ON t.id = k.thread_id
         WHERE ${where.join(" AND ")} ORDER BY k.created_at, k.id LIMIT $${params.push(size + 1)}`,
        params,
      );
      const { data, next_cursor } = toPage(result.rows, size);
      request.rowsReturned = data.length;
      return { data, next_cursor };
    },
  );

  v1.post<{ Body: { items: NewTask[] } }>(
    "/tasks",
    { preValidation, schema: { body: createBodySchema } },
    async (request, reply) => {
      const { items } = request.body;
      items.forEach(checkNewTask);
      const key = keyOf(request);
      const data = await inTransaction(pool, async (client) => {
        // Cả lô hoặc không gì: một thread ngoài phạm vi (hay không có) là 404 cho cả lô. Việc manual không có thread nên không kiểm.
        const threadIds = [...new Set(items.flatMap((item) => (item.thread_id === undefined ? [] : [item.thread_id])))];
        if (threadIds.length > 0) {
          const params: unknown[] = [threadIds];
          const visible = await client.query<{ id: string }>(
            `SELECT t.id FROM threads t WHERE t.id = ANY($1::text[]) AND ${inScope(key.scope, "t.id", params)}`,
            params,
          );
          if (visible.rows.length !== threadIds.length) throw notFound();
        }
        const out: { id: string; created: boolean }[] = [];
        for (const item of items) {
          const manual = item.thread_id === undefined;
          const values = [item.thread_id ?? null, item.kind, item.text, item.fingerprint, item.due_date ?? null, item.event_start ?? null, item.event_end ?? null];
          // Việc manual dùng unique index một phần (thread_id IS NULL), việc zalo dùng UNIQUE (thread_id, fingerprint).
          const inserted = await client.query<{ id: string }>(
            `INSERT INTO tasks (thread_id,source,kind,text,fingerprint,due_date,event_start,event_end)
             VALUES ($1,${manual ? "'manual'" : "'zalo'"},$2,$3,$4,$5,$6,$7)
             ON CONFLICT ${manual ? "(fingerprint) WHERE thread_id IS NULL" : "(thread_id, fingerprint)"} DO NOTHING RETURNING id::text AS id`,
            values,
          );
          const created = inserted.rows[0];
          if (created) {
            out.push({ id: created.id, created: true });
            continue;
          }
          const existing = await client.query<{ id: string }>(
            manual ? "SELECT id::text AS id FROM tasks WHERE thread_id IS NULL AND fingerprint=$1" : "SELECT id::text AS id FROM tasks WHERE thread_id=$1 AND fingerprint=$2",
            manual ? [item.fingerprint] : [item.thread_id, item.fingerprint],
          );
          out.push({ id: existing.rows[0]?.id ?? "", created: false });
        }
        return out;
      });
      request.rowsReturned = data.length;
      return reply.code(200).send({ data });
    },
  );

  v1.patch<{ Params: { id: string }; Body: TaskPatch }>(
    "/tasks/:id",
    { preValidation, schema: { body: patchBodySchema } },
    async (request) => {
      const { id } = request.params;
      const patch = request.body;
      if (!TASK_ID.test(id)) throw notFound();
      const key = keyOf(request);
      const task = await inTransaction(pool, async (client) => {
        const params: unknown[] = [id];
        const found = await client.query<{ status: Status }>(
          `SELECT k.status FROM tasks k WHERE k.id = $1::bigint AND (k.thread_id IS NULL OR ${inScope(key.scope, "k.thread_id", params)}) FOR UPDATE`,
          params,
        );
        const current = found.rows[0];
        if (!current) throw notFound();
        const status = patch.status ?? current.status;
        if (patch.status === "snoozed" && patch.snooze_until === undefined) throw invalid("snooze_until is required when status is snoozed");
        if (patch.snooze_until !== undefined && status !== "snoozed") throw invalid("snooze_until only applies to a snoozed task");
        // done_by chỉ có nghĩa với việc đã xong.
        if (patch.done_by !== undefined && status !== "done") throw invalid("done_by only applies to a done task");

        const sets = ["updated_at = now()"];
        const values: unknown[] = [id];
        const set = (column: string, value: unknown) => sets.push(`${column} = $${values.push(value)}`);
        if (patch.status !== undefined) {
          set("status", patch.status);
          // Đóng lần đầu mới ghi giờ đóng; done -> dismissed giữ giờ đóng cũ. Về open/snoozed là mở lại.
          sets.push(patch.status === "done" || patch.status === "dismissed" ? "closed_at = coalesce(closed_at, now())" : "closed_at = NULL");
          if (patch.status !== "done") sets.push("done_by = NULL");
          // Rời trạng thái hoãn thì bỏ ngày hoãn cũ.
          if (patch.status !== "snoozed") sets.push("snooze_until = NULL");
        }
        if (patch.snooze_until !== undefined) set("snooze_until", patch.snooze_until);
        if (patch.calendar_event_id !== undefined) set("calendar_event_id", patch.calendar_event_id);
        if (patch.done_by !== undefined) set("done_by", patch.done_by);

        await client.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = $1::bigint`, values);
        const updated = await client.query(`SELECT ${TASK_COLUMNS} FROM tasks k LEFT JOIN threads t ON t.id = k.thread_id WHERE k.id = $1::bigint`, [id]);
        return updated.rows[0];
      });
      request.rowsReturned = 1;
      return task;
    },
  );
}
