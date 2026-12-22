// Đọc thêm từ Zalo (spec 2026-12-22 Phần B, B1): poll, nhắc hẹn, bảng tin nhóm, thành viên chờ duyệt và bị chặn, link nhóm,
// bạn bè, cài đặt hội thoại, sticker. Chỉ đọc: mỗi route gọi đúng một (hay hai) API đọc của ZaloClient.read, qua hàng đợi
// chậm của listener (cách nhau ≥ 3 giây), lưu đệm 60 giây trong bộ nhớ. Kết quả là dạng zca-js trả (Zalo có thể đổi).
// Phạm vi key: route theo cuộc chat thì cuộc chat phải trong phạm vi (không thì 404); route không theo cuộc chat
// (bạn bè, cài đặt hội thoại) chỉ cho key phạm vi "tất cả" (không thì 403). Không log nội dung trả về.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { ZaloReadCall, ZaloThreadKind } from "../zalo/client.js";
import { ApiError, notFound } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { resolvePoll } from "./messageFile.js";
import { inScope } from "./scope.js";

/** Hàng đợi đọc của listener đang chạy (ZaloRateLimit.read); null khi listener chưa kết nối. */
export type ZaloReaderSource = () => ((call: ZaloReadCall) => Promise<unknown>) | null;

export const READ_CACHE_MS = 60_000;
const CACHE_MAX = 500;
const THREAD_ID = /^[^\0]{1,200}$/;
const NUMERIC_ID = /^\d{1,18}$/;

const page = { type: "integer", minimum: 1, maximum: 1000, default: 1 } as const;
const count = (maximum: number, fallback: number) => ({ type: "integer", minimum: 1, maximum, default: fallback }) as const;
const query = (properties: object, required: string[] = []) => ({ querystring: { type: "object", additionalProperties: false, properties, required } });
const noQuery = query({});

type Cached = { at: number; value: unknown };

export function registerZaloReadRoutes(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, reader: ZaloReaderSource, now: () => number = Date.now): void {
  const cache = new Map<string, Cached>();

  /** Gọi Zalo qua hàng đợi, có đệm. Lỗi đổi sang lỗi API, không lộ message của zca-js. */
  const read = async (call: ZaloReadCall): Promise<unknown> => {
    const cacheKey = JSON.stringify(call);
    const hit = cache.get(cacheKey);
    if (hit && now() - hit.at < READ_CACHE_MS) return hit.value;
    const run = reader();
    if (!run) throw new ApiError(503, "zalo_unavailable", "Zalo session is not ready");
    try {
      const value = await run(call);
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
      cache.set(cacheKey, { at: now(), value });
      return value;
    } catch (error) {
      const timedOut = error instanceof Error && error.message === "Zalo command timed out";
      logger.warn("zalo read failed", { call: call.name, code: errorCode(error) ?? null, timed_out: timedOut });
      if (timedOut) throw new ApiError(504, "zalo_timeout", "Zalo did not answer in time");
      throw new ApiError(502, "zalo_error", "Zalo refused or failed the request");
    }
  };

  /** Cuộc chat trong phạm vi key; không có hay ngoài phạm vi thì 404. */
  const visibleThread = async (key: ApiKey, id: string): Promise<{ id: string; type: ZaloThreadKind }> => {
    if (!THREAD_ID.test(id)) throw notFound();
    const params: unknown[] = [id];
    const found = await pool.query<{ id: string; type: ZaloThreadKind }>(
      `SELECT t.id, t.type FROM threads t WHERE t.id = $1 AND ${inScope(key.scope, "t.id", params)}`,
      params,
    );
    const thread = found.rows[0];
    if (!thread) throw notFound();
    return thread;
  };

  const visibleGroup = async (key: ApiKey, id: string): Promise<string> => {
    const thread = await visibleThread(key, id);
    if (thread.type !== "group") throw new ApiError(400, "not_a_group", "This chat is not a group");
    return thread.id;
  };

  const requireAll = (key: ApiKey): void => {
    if (!key.scope.all) throw new ApiError(403, "forbidden", "Only a key with access to all chats can read this");
  };

  const reply = <T>(request: FastifyRequest, data: T): { data: T } => {
    request.rowsReturned = 1;
    return { data };
  };

  // Poll của một tin `group.poll`: tin phải trong phạm vi key.
  v1.get<{ Params: { msg_id: string } }>("/messages/:msg_id/poll", { schema: noQuery }, async (request) => {
    const { msg_id: msgId } = request.params;
    if (!THREAD_ID.test(msgId)) throw notFound();
    const params: unknown[] = [msgId];
    const found = await pool.query(
      `SELECT m.msg_id, m.msg_type AS type, m.attachment, m.recalled_at FROM messages m WHERE m.msg_id = $1 AND ${inScope(keyOf(request).scope, "m.thread_id", params)}`,
      params,
    );
    const message = found.rows[0] as { msg_id: string; type: string | null; attachment: unknown; recalled_at: unknown } | undefined;
    if (!message) throw notFound();
    const poll = resolvePoll(message);
    if (!poll) throw new ApiError(404, "no_poll", "This message is not a poll");
    return reply(request, await read({ name: "getPollDetail", pollId: Number(poll.poll_id) }));
  });

  v1.get<{ Params: { id: string }; Querystring: { page: number; count: number } }>(
    "/threads/:id/reminders", { schema: query({ page, count: count(50, 20) }) },
    async (request) => {
      const thread = await visibleThread(keyOf(request), request.params.id);
      const { page: p, count: c } = request.query;
      return reply(request, await read({ name: "getListReminder", threadId: thread.id, kind: thread.type, page: p, count: c }));
    },
  );

  // Ai trả lời nhắc hẹn (tham gia, không tham gia): nhắc hẹn phải nằm trong danh sách của cuộc chat (trang đầu, 50 mục).
  v1.get<{ Params: { id: string; reminder_id: string } }>("/threads/:id/reminders/:reminder_id/responses", { schema: noQuery }, async (request) => {
    const thread = await visibleThread(keyOf(request), request.params.id);
    const reminderId = request.params.reminder_id;
    if (!NUMERIC_ID.test(reminderId) && !/^[A-Za-z0-9_-]{1,64}$/.test(reminderId)) throw notFound();
    const list = await read({ name: "getListReminder", threadId: thread.id, kind: thread.type, page: 1, count: 50 });
    const ids = (Array.isArray(list) ? list : []).map((item) => {
      const record = item as Record<string, unknown> | null;
      return String(record?.id ?? record?.reminderId ?? "");
    });
    if (!ids.includes(reminderId)) throw notFound();
    return reply(request, await read({ name: "getReminderResponses", reminderId }));
  });

  v1.get<{ Params: { id: string }; Querystring: { page: number; count: number } }>(
    "/threads/:id/board", { schema: query({ page, count: count(50, 20) }) },
    async (request) => {
      const groupId = await visibleGroup(keyOf(request), request.params.id);
      return reply(request, await read({ name: "getListBoard", groupId, page: request.query.page, count: request.query.count }));
    },
  );

  v1.get<{ Params: { id: string } }>("/threads/:id/members/pending", { schema: noQuery }, async (request) => {
    const groupId = await visibleGroup(keyOf(request), request.params.id);
    return reply(request, await read({ name: "getPendingGroupMembers", groupId }));
  });

  v1.get<{ Params: { id: string }; Querystring: { page: number; count: number } }>(
    "/threads/:id/members/blocked", { schema: query({ page, count: count(50, 50) }) },
    async (request) => {
      const groupId = await visibleGroup(keyOf(request), request.params.id);
      return reply(request, await read({ name: "getGroupBlockedMember", groupId, page: request.query.page, count: request.query.count }));
    },
  );

  v1.get<{ Params: { id: string } }>("/threads/:id/link", { schema: noQuery }, async (request) => {
    const groupId = await visibleGroup(keyOf(request), request.params.id);
    return reply(request, await read({ name: "getGroupLinkDetail", groupId }));
  });

  v1.get<{ Querystring: { page: number; count: number } }>("/friends", { schema: query({ page, count: count(200, 100) }) }, async (request) => {
    requireAll(keyOf(request));
    return reply(request, await read({ name: "getAllFriends", page: request.query.page, count: request.query.count }));
  });

  v1.get<{ Querystring: { page: number; count: number } }>("/friends/aliases", { schema: query({ page, count: count(200, 100) }) }, async (request) => {
    requireAll(keyOf(request));
    return reply(request, await read({ name: "getAliasList", page: request.query.page, count: request.query.count }));
  });

  v1.get("/friends/sent-requests", { schema: noQuery }, async (request) => {
    requireAll(keyOf(request));
    return reply(request, await read({ name: "getSentFriendRequest" }));
  });

  const SETTINGS = { labels: "getLabels", pinned: "getPinConversations", muted: "getMute", archived: "getArchivedChatList", hidden: "getHiddenConversations" } as const;
  for (const [path, name] of Object.entries(SETTINGS)) {
    v1.get(`/conversations/${path}`, { schema: noQuery }, async (request) => {
      requireAll(keyOf(request));
      const value = await read({ name });
      // Cuộc chat ẩn: Zalo trả cả mã PIN mở khoá (dạng băm). Không bao giờ chuyển ra ngoài.
      if (name === "getHiddenConversations" && value && typeof value === "object") {
        const rest: Record<string, unknown> = { ...(value as Record<string, unknown>) };
        delete rest.pin;
        return reply(request, rest);
      }
      return reply(request, value);
    });
  }

  // Sticker: không phải dữ liệu riêng, key nào cũng đọc được. Tìm theo từ khoá, kèm chi tiết để gửi sau này.
  v1.get<{ Querystring: { q: string; limit: number } }>(
    "/stickers", { schema: query({ q: { type: "string", minLength: 1, maxLength: 50 }, limit: count(50, 20) }, ["q"]) },
    async (request) => reply(request, await read({ name: "searchSticker", keyword: request.query.q, limit: request.query.limit })),
  );

  v1.get<{ Querystring: { ids: string } }>(
    "/stickers/detail", { schema: query({ ids: { type: "string", minLength: 1, maxLength: 400, pattern: "^\\d{1,12}(,\\d{1,12}){0,29}$" } }, ["ids"]) },
    async (request) => reply(request, await read({ name: "getStickersDetail", stickerIds: request.query.ids.split(",").map(Number) })),
  );
}
