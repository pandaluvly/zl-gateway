import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { cursorTimestampSql, decodeCursor, toPage, type Cursor } from "./cursor.js";
import { ApiError, notFound } from "./errors.js";
import { MESSAGE_CREATED, registerEventRoutes, WEBHOOK_EVENT_TYPES } from "./events.js";
import { authenticate, type ApiKey } from "./keys.js";
import { messageColumns } from "./messageColumns.js";
import { registerMessageFileRoute, withMessageExtras, type FetchFn } from "./messageFile.js";
import { registerActionRoutes } from "./actions.js";
import { registerOutboxRoutes, type ZaloClientSource } from "./outbox.js";
import { inScope, tagScope } from "./scope.js";
import { registerTaskRoutes } from "./tasks.js";
import { registerTranscriptRoutes } from "./transcripts.js";
import { CONFIRM_OFF, type ConfirmSettings } from "../confirm/settings.js";
import { createZaloReads, registerZaloReadRoutes, type ZaloReaderSource } from "./zaloReads.js";
import { checkWebhookUrl, WebhookUrlError, type Resolver } from "./ssrf.js";
import { createWebhookSecret, type ThreadFilter } from "./webhooks.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Route không cần key vì tự kiểm chữ ký. */
    signed?: boolean;
  }
  interface FastifyRequest {
    apiKey: ApiKey | null;
    rowsReturned: number | null;
  }
}

export type RouteDependencies = Readonly<{
  pool: Pool;
  encryptionKey: Buffer;
  resolveHost?: Resolver;
  /** Client Zalo của listener đang kết nối (null nếu chưa). Chỉ outbox dùng, và chỉ để gửi khi SEND_MODE=approve. */
  zaloClient?: ZaloClientSource;
  /** Đẩy sự kiện vừa ghi cho webhook (WebhookDispatcher.publishEvent). Không đặt thì chỉ ghi, không đẩy. */
  publishEvent?: (id: string) => void;
  /** Đồng hồ cho lịch dọn sự kiện (test). */
  now?: () => number;
  /** fetch để tải file từ CDN Zalo (test thay bằng fetch giả, không gọi mạng thật). */
  fetchMedia?: FetchFn;
  /** Trần tải hộ file khách gửi (mặc định 2 GB, biến MAX_DOWNLOAD_BYTES). */
  maxDownloadBytes?: number;
  /** Thư mục cất byte tệp kèm của nháp (biến OUTBOX_FILES_DIR). Không đặt thì byte nằm trong Postgres, trần nhỏ như cũ. */
  outboxFilesDir?: string;
  /** Đọc thêm từ Zalo qua hàng đợi chậm của listener (B1). Không đặt thì các route đó trả 503. */
  zaloReader?: ZaloReaderSource;
  /** Kênh xác nhận việc nặng (CONFIRM_CHANNEL). Không đặt thì việc nặng bị từ chối. */
  confirm?: ConfirmSettings;
  /** fetch gọi Telegram cho kênh xác nhận (test thay bằng fetch giả). */
  confirmFetch?: typeof fetch;
}>;

type MessageRow = { msg_id: string; type: string | null; attachment: unknown; recalled_at: unknown };

const text = { type: "string", minLength: 1, maxLength: 200 } as const;
const time = { type: "string", format: "date-time" } as const;
const cursor = { type: "string", minLength: 1, maxLength: 600 } as const;
const include = { type: "string", enum: ["raw"] } as const;
const order = { type: "string", enum: ["asc", "desc"], default: "asc" } as const;
const limit = (maximum: number, fallback: number) => ({ type: "integer", minimum: 1, maximum, default: fallback }) as const;
const querystring = (properties: object, required: string[] = []) =>
  ({ querystring: { type: "object", additionalProperties: false, properties, required } });
const names = { type: "array", minItems: 1, maxItems: 100, items: text } as const;

const MESSAGE_CURSOR_ID = /^\d{1,18}$/;
const TEXT_CURSOR_ID = /^[^\0]{1,200}$/;

const keyOf = (request: FastifyRequest): ApiKey => {
  // onRequest đã chặn; ném ở đây để lỡ gỡ hook thì route đóng chứ không mở.
  if (!request.apiKey) throw new ApiError(401, "unauthorized", "Missing or invalid API key");
  return request.apiKey;
};

function parseCursor(value: string | undefined, idPattern: RegExp): Cursor | undefined {
  if (value === undefined) return undefined;
  const parsed = decodeCursor(value, idPattern);
  if (!parsed) throw new ApiError(400, "invalid_cursor", "Invalid cursor");
  return parsed;
}

/** Chuỗi con, không phân biệt hoa thường và dấu; không dùng LIKE nên `%` `_` là ký tự thường. */
const contains = (expression: string, parameter: string): string =>
  `position(lower(f_unaccent(${parameter})) IN lower(f_unaccent(${expression}))) > 0`;

const THREAD_COLUMNS = `t.id, t.type, t.name,
  ARRAY(SELECT tt.tag FROM thread_tags tt WHERE tt.thread_id = t.id ORDER BY tt.tag) AS tags,
  t.member_count, t.last_message_at`;

type MessageQuery = { tag?: string; sender?: string; since?: string; until?: string; limit: number; cursor?: string; include?: "raw"; order?: "asc" | "desc" };

async function messagePage(pool: Pool, key: ApiKey, query: MessageQuery, threadId?: string) {
  const after = parseCursor(query.cursor, MESSAGE_CURSOR_ID);
  // Hai chuỗi cố định, không ghép chữ của request vào SQL.
  const [direction, beyond] = query.order === "desc" ? ["DESC", "<"] : ["ASC", ">"];
  const params: unknown[] = [];
  const where = [inScope(key.scope, "m.thread_id", params)];
  if (threadId !== undefined) where.push(`m.thread_id = $${params.push(threadId)}`);
  if (query.tag) where.push(inScope(tagScope(query.tag), "m.thread_id", params));
  if (query.sender) where.push(`m.sender_uid = $${params.push(query.sender)}`);
  if (query.since) where.push(`m.ts >= $${params.push(query.since)}::timestamptz`);
  if (query.until) where.push(`m.ts < $${params.push(query.until)}::timestamptz`);
  if (after) where.push(`(m.ts, m.id) ${beyond} ($${params.push(after.ts)}::timestamptz, $${params.push(after.id)}::bigint)`);
  const result = await pool.query<MessageRow & { cursor_ts: string; cursor_id: string }>(
    `SELECT ${messageColumns(key.scope.all && query.include === "raw")}, ${cursorTimestampSql("m.ts")} AS cursor_ts, m.id::text AS cursor_id
     FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.ts ${direction}, m.id ${direction} LIMIT $${params.push(query.limit + 1)}`,
    params,
  );
  return toPage(result.rows.map(withMessageExtras), query.limit, query.cursor ?? null);
}

async function visibleThread(pool: Pool, key: ApiKey, id: string) {
  const params: unknown[] = [id];
  const result = await pool.query<{ id: string }>(`SELECT ${THREAD_COLUMNS} FROM threads t WHERE t.id=$1 AND ${inScope(key.scope, "t.id", params)}`, params);
  const thread = result.rows[0];
  if (!thread) throw notFound();
  return thread;
}

/** Tên hiện của `p`. Tên chủ tài khoản lưu trong máy là chuyện riêng: chỉ key thấy tất cả mới được đọc và tìm theo. */
const shownName = (key: ApiKey): string => key.scope.all ? "coalesce(p.contact_name, p.display_name, p.zalo_name)" : "p.display_name";

/** Key hẹp: chỉ người là thành viên hoặc người gửi tin trong thread thuộc phạm vi. Key thấy tất cả: mọi người đã lưu, kể cả bạn bè chưa có chat. */
function peopleQuery(key: ApiKey, params: unknown[]): string {
  // Không trả first_seen_at/last_seen_at: chúng tính cả hoạt động ở thread ngoài phạm vi.
  const visible = key.scope.all ? "" : `WITH visible AS (
      SELECT mb.uid FROM members mb WHERE ${inScope(key.scope, "mb.thread_id", params)}
      UNION
      SELECT m.sender_uid FROM messages m WHERE m.sender_uid IS NOT NULL AND ${inScope(key.scope, "m.thread_id", params)}
    )`;
  return `${visible}
    SELECT p.uid, ${shownName(key)} AS display_name, p.zalo_name,
      coalesce((SELECT json_agg(json_build_object('alias', a.alias, 'note', a.note) ORDER BY a.id) FROM people_aliases a WHERE a.uid = p.uid), '[]'::json) AS aliases,
      '1970-01-01T00:00:00Z' AS cursor_ts, p.uid AS cursor_id
    FROM people p ${key.scope.all ? "" : "JOIN visible v ON v.uid = p.uid"}`;
}

export const v1Routes = ({ pool, encryptionKey, resolveHost, zaloClient = () => null, publishEvent = () => undefined, now = Date.now, fetchMedia = fetch, maxDownloadBytes, outboxFilesDir, zaloReader = () => null, confirm = CONFIRM_OFF, confirmFetch }: RouteDependencies): FastifyPluginAsync => async (v1) => {
  // Hook gắn vào route của plugin, không so chuỗi URL: /%761/… vẫn khớp route /v1.
  v1.addHook("onRequest", async (request) => {
    // Đường duy nhất không cần key: tự kiểm chữ ký (POST /v1/confirmations/answer).
    if (request.routeOptions.config.signed === true) return;
    request.apiKey = await authenticate(pool, request.headers.authorization);
    keyOf(request);
  });
  v1.setNotFoundHandler(() => { throw notFound(); });

  v1.get<{ Querystring: { tag?: string; type?: string; q?: string; limit: number; cursor?: string } }>(
    "/threads",
    { schema: querystring({ tag: text, type: { type: "string", enum: ["group", "user"] }, q: text, limit: limit(200, 100), cursor }) },
    async (request) => {
      const { tag, type, q, limit: size, cursor: raw } = request.query;
      const after = parseCursor(raw, TEXT_CURSOR_ID);
      const params: unknown[] = [];
      const where = [inScope(keyOf(request).scope, "t.id", params)];
      if (tag) where.push(inScope(tagScope(tag), "t.id", params));
      if (type) where.push(`t.type = $${params.push(type)}`);
      if (q) where.push(contains("coalesce(t.name, '')", `$${params.push(q)}`));
      // Xếp theo created_at (không đổi) chứ không theo last_message_at, để tin mới đến không làm lệch trang.
      if (after) where.push(`(t.created_at, t.id) > ($${params.push(after.ts)}::timestamptz, $${params.push(after.id)})`);
      const result = await pool.query<{ cursor_ts: string; cursor_id: string }>(
        `SELECT ${THREAD_COLUMNS}, ${cursorTimestampSql("t.created_at")} AS cursor_ts, t.id AS cursor_id
         FROM threads t WHERE ${where.join(" AND ")} ORDER BY t.created_at, t.id LIMIT $${params.push(size + 1)}`,
        params,
      );
      const { data, next_cursor } = toPage(result.rows, size);
      request.rowsReturned = data.length;
      return { data, next_cursor };
    },
  );

  v1.get<{ Params: { id: string } }>("/threads/:id", { schema: querystring({}) }, async (request) => {
    const thread = await visibleThread(pool, keyOf(request), request.params.id);
    const members = await pool.query(
      `SELECT mb.uid, coalesce(${shownName(keyOf(request))}, p.zalo_name) AS name, mb.role, mb.left_at FROM members mb JOIN people p ON p.uid = mb.uid WHERE mb.thread_id=$1 ORDER BY mb.uid`,
      [thread.id],
    );
    request.rowsReturned = 1;
    return { ...thread, members: members.rows };
  });

  v1.get<{ Params: { id: string }; Querystring: MessageQuery }>(
    "/threads/:id/messages",
    { schema: querystring({ since: time, until: time, limit: limit(500, 100), cursor, include, order }) },
    async (request) => {
      const key = keyOf(request);
      const thread = await visibleThread(pool, key, request.params.id);
      const page = await messagePage(pool, key, request.query, thread.id);
      request.rowsReturned = page.data.length;
      return page;
    },
  );

  v1.get<{ Querystring: MessageQuery }>(
    "/messages",
    { schema: querystring({ tag: text, sender: { type: "string", pattern: "^\\d{1,30}$" }, since: time, limit: limit(500, 100), cursor, include, order }) },
    async (request) => {
      const page = await messagePage(pool, keyOf(request), request.query);
      request.rowsReturned = page.data.length;
      return page;
    },
  );

  v1.get<{ Querystring: { q: string; tag?: string; thread?: string; from?: string; to?: string; sender?: string; limit: number; include?: "raw" } }>(
    "/search",
    { schema: querystring({ q: { type: "string", minLength: 2, maxLength: 200 }, tag: text, thread: text, from: time, to: time, sender: text, limit: limit(100, 50), include }, ["q"]) },
    async (request) => {
      const key = keyOf(request);
      const { q, tag, thread, from, to, sender, limit: size } = request.query;
      const params: unknown[] = [q];
      const query = "plainto_tsquery('simple', f_unaccent($1))";
      // Cả chữ máy nghe được từ tin thoại; tin đã thu hồi thì chữ đó không được tìm thấy nữa.
      // OR làm từ hiếm phải quét bảng (đo 27/12/2026: 70 ms với 300.000 tin); gộp hai nhánh bằng UNION thì từ có ở mọi tin mất 815 ms.
      const where = [`(m.search @@ ${query} OR (m.recalled_at IS NULL AND m.msg_id IN (SELECT x.msg_id FROM message_transcripts x WHERE x.status = 'done' AND x.search @@ ${query})))`, inScope(key.scope, "m.thread_id", params)];
      if (tag) where.push(inScope(tagScope(tag), "m.thread_id", params));
      if (thread) where.push(`m.thread_id = $${params.push(thread)}`);
      if (sender) where.push(`m.sender_uid = $${params.push(sender)}`);
      if (from) where.push(`m.ts >= $${params.push(from)}::timestamptz`);
      if (to) where.push(`m.ts < $${params.push(to)}::timestamptz`);
      const result = await pool.query<MessageRow>(
        `SELECT ${messageColumns(key.scope.all && request.query.include === "raw")} FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.ts DESC, m.id DESC LIMIT $${params.push(size)}`,
        params,
      );
      request.rowsReturned = result.rows.length;
      return { data: result.rows.map(withMessageExtras) };
    },
  );

  v1.get<{ Querystring: { q?: string; limit: number; cursor?: string } }>(
    "/people",
    { schema: querystring({ q: text, limit: limit(200, 100), cursor }) },
    async (request) => {
      const { q, limit: size, cursor: raw } = request.query;
      const after = parseCursor(raw, TEXT_CURSOR_ID);
      const params: unknown[] = [];
      const base = peopleQuery(keyOf(request), params);
      const where = ["TRUE"];
      if (q) {
        const parameter = `$${params.push(q)}::text`;
        where.push(`(${contains(`coalesce(p.display_name, '') || ' ' || coalesce(p.zalo_name, '')${keyOf(request).scope.all ? " || ' ' || coalesce(p.contact_name, '')" : ""}`, parameter)}
          OR EXISTS (SELECT 1 FROM people_aliases a WHERE a.uid = p.uid AND ${contains("a.alias", parameter)}))`);
      }
      if (after) where.push(`p.uid > $${params.push(after.id)}`);
      const result = await pool.query<{ cursor_ts: string; cursor_id: string }>(`${base} WHERE ${where.join(" AND ")} ORDER BY p.uid LIMIT $${params.push(size + 1)}`, params);
      const { data, next_cursor } = toPage(result.rows, size);
      request.rowsReturned = data.length;
      return { data, next_cursor };
    },
  );

  v1.get<{ Params: { uid: string } }>("/people/:uid", { schema: querystring({}) }, async (request) => {
    const params: unknown[] = [];
    const base = peopleQuery(keyOf(request), params);
    const result = await pool.query<{ cursor_ts: string; cursor_id: string }>(`${base} WHERE p.uid = $${params.push(request.params.uid)}`, params);
    const [person] = toPage(result.rows, 1).data;
    if (!person) throw notFound();
    request.rowsReturned = 1;
    return person;
  });

  v1.post<{ Body: { url: string; thread_filter?: ThreadFilter; events?: string[] } }>(
    "/webhooks",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["url"],
          properties: {
            url: { type: "string", minLength: 1, maxLength: 2000 },
            thread_filter: { type: "object", additionalProperties: false, properties: { tags: names, thread_ids: names } },
            events: { type: "array", minItems: 1, maxItems: WEBHOOK_EVENT_TYPES.length, uniqueItems: true, items: { type: "string", enum: [...WEBHOOK_EVENT_TYPES] } },
          },
        },
      },
    },
    async (request, reply) => {
      const key = keyOf(request);
      const { url, thread_filter: filter = {}, events = [MESSAGE_CREATED] } = request.body;
      // Sự kiện chung đọc được qua webhook thì cũng phải đọc được qua GET /v1/events.
      if (events.some((type) => type !== MESSAGE_CREATED) && !key.canReadEvents) {
        throw new ApiError(403, "forbidden", "This key cannot subscribe to events other than message.created");
      }
      try {
        await checkWebhookUrl(url, resolveHost);
      } catch (error) {
        if (error instanceof WebhookUrlError) throw new ApiError(400, "invalid_webhook_url", error.message);
        throw error;
      }
      const secret = createWebhookSecret(encryptionKey);
      const result = await pool.query<{ id: string }>(
        "INSERT INTO webhooks (key_id,url,thread_filter,events,secret_ciphertext,secret_iv,secret_tag) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id::text AS id",
        [key.id, url, filter, events, secret.ciphertext, secret.iv, secret.tag],
      );
      return reply.code(201).send({ id: result.rows[0]?.id, secret: secret.secret });
    },
  );

  v1.get("/webhooks", { schema: querystring({}) }, async (request) => {
    const result = await pool.query(
      "SELECT id::text AS id, url, thread_filter, events, active, created_at, last_delivery_at, last_status FROM webhooks WHERE key_id=$1 ORDER BY webhooks.id",
      [keyOf(request).id],
    );
    request.rowsReturned = result.rows.length;
    return { data: result.rows };
  });

  v1.delete<{ Params: { id: string } }>("/webhooks/:id", async (request, reply) => {
    const { id } = request.params;
    const result = /^\d{1,18}$/.test(id)
      ? await pool.query("DELETE FROM webhooks WHERE id=$1 AND key_id=$2 RETURNING id", [id, keyOf(request).id])
      : { rows: [] };
    if (result.rows.length === 0) throw notFound();
    return reply.code(204).send();
  });

  registerTranscriptRoutes(v1, pool, keyOf);
  registerMessageFileRoute(v1, pool, keyOf, fetchMedia, maxDownloadBytes === undefined ? {} : { maxBytes: maxDownloadBytes });
  registerTaskRoutes(v1, pool, keyOf);
  const zaloReads = createZaloReads(zaloReader, now);
  registerZaloReadRoutes(v1, pool, keyOf, zaloReads);
  registerOutboxRoutes(v1, pool, keyOf, zaloClient, outboxFilesDir === undefined ? {} : { filesDir: outboxFilesDir });
  registerActionRoutes(v1, pool, keyOf, zaloClient, zaloReads, confirm, confirmFetch);
  registerEventRoutes(v1, pool, keyOf, { publishEvent, now });
};
