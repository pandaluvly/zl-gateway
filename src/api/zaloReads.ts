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
import { parseReceived } from "../zalo/friendRequests.js";
import { ApiError, notFound } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { resolvePoll } from "./messageFile.js";
import { inScope } from "./scope.js";

/** Hàng đợi đọc của listener đang chạy (ZaloRateLimit.read); null khi listener chưa kết nối. */
export type ZaloReaderSource = () => ((call: ZaloReadCall) => Promise<unknown>) | null;

export const READ_CACHE_MS = 60_000;
/** Số lần đọc Zalo đang chờ cùng lúc (mọi key). Quá thì 429: hàng đợi dùng chung với listener, không được dồn. */
export const MAX_PENDING_READS = 10;
/** Số lần đọc Zalo (không tính đệm) mỗi key mỗi phút. */
export const READS_PER_KEY_PER_MINUTE = 20;
const CACHE_MAX = 500;
const THREAD_ID = /^[^\0]{1,200}$/;
const NUMERIC_ID = /^\d{1,18}$/;

const page = { type: "integer", minimum: 1, maximum: 100, default: 1 } as const;
const count = (maximum: number, fallback: number) => ({ type: "integer", minimum: 1, maximum, default: fallback }) as const;
const query = (properties: object, required: string[] = []) => ({ querystring: { type: "object", additionalProperties: false, properties, required } });
const noQuery = query({});

type Cached = { at: number; value: unknown };

/** Một lần đọc Zalo thay cho một key. `fresh`: bỏ qua đệm (hàng chờ thao tác đọc lại ngay trước khi chạy). */
export type ZaloReads = (key: ApiKey, call: ZaloReadCall, options?: { fresh?: boolean }) => Promise<unknown>;

/** Gọi Zalo qua hàng đợi, có đệm, gộp request trùng, có trần. Lỗi đổi sang lỗi API, không lộ message của zca-js. */
export function createZaloReads(reader: ZaloReaderSource, now: () => number = Date.now): ZaloReads {
  const cache = new Map<string, Cached>();
  /** Lần đọc đang chạy theo khoá: request giống hệt nhau đến cùng lúc dùng chung một lần gọi Zalo. */
  const inflight = new Map<string, Promise<unknown>>();
  /** Mốc thời gian các lần gọi Zalo của mỗi key trong phút gần nhất. */
  const recent = new Map<string, number[]>();

  return async (key, call, { fresh = false } = {}) => {
    // `fresh` không ghép vào lần đọc thường đang chạy: lần đó có thể bắt đầu trước một thao tác ghi, trả bản cũ.
    const cacheKey = JSON.stringify(call);
    const flightKey = fresh ? `fresh:${cacheKey}` : cacheKey;
    const hit = cache.get(cacheKey);
    if (!fresh && hit && now() - hit.at < READ_CACHE_MS) return hit.value;
    const running = inflight.get(flightKey);
    if (running) return running;
    const run = reader();
    if (!run) throw new ApiError(503, "zalo_unavailable", "Zalo session is not ready");
    if (inflight.size >= MAX_PENDING_READS) throw new ApiError(429, "zalo_busy", "Too many Zalo reads waiting; try again shortly");
    const times = (recent.get(key.id) ?? []).filter((at) => now() - at < 60_000);
    if (times.length >= READS_PER_KEY_PER_MINUTE) throw new ApiError(429, "rate_limited", `At most ${READS_PER_KEY_PER_MINUTE} Zalo reads a minute per key`);
    times.push(now());
    recent.set(key.id, times);
    const work = (async () => {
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
      } finally {
        inflight.delete(flightKey);
      }
    })();
    inflight.set(flightKey, work);
    return work;
  };
}

export function registerZaloReadRoutes(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, read: ZaloReads): void {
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
    return reply(request, await read(keyOf(request), { name: "getPollDetail", pollId: Number(poll.poll_id) }));
  });

  v1.get<{ Params: { id: string }; Querystring: { page: number; count: number } }>(
    "/threads/:id/reminders", { schema: query({ page, count: count(50, 20) }) },
    async (request) => {
      const thread = await visibleThread(keyOf(request), request.params.id);
      const { page: p, count: c } = request.query;
      return reply(request, await read(keyOf(request), { name: "getListReminder", threadId: thread.id, kind: thread.type, page: p, count: c }));
    },
  );

  // Ai trả lời nhắc hẹn (tham gia, không tham gia): nhắc hẹn phải nằm trong 50 nhắc hẹn đầu của cuộc chat (giới hạn có ghi
  // trong openapi.yaml). Id so dạng chuỗi.
  v1.get<{ Params: { id: string; reminder_id: string } }>("/threads/:id/reminders/:reminder_id/responses", { schema: noQuery }, async (request) => {
    const thread = await visibleThread(keyOf(request), request.params.id);
    const reminderId = request.params.reminder_id;
    if (!NUMERIC_ID.test(reminderId) && !/^[A-Za-z0-9_-]{1,64}$/.test(reminderId)) throw notFound();
    const list = await read(keyOf(request), { name: "getListReminder", threadId: thread.id, kind: thread.type, page: 1, count: 50 });
    const ids = (Array.isArray(list) ? list : []).map((item) => {
      const record = item as Record<string, unknown> | null;
      return String(record?.id ?? record?.reminderId ?? "");
    });
    if (!ids.includes(reminderId)) throw notFound();
    return reply(request, await read(keyOf(request), { name: "getReminderResponses", reminderId }));
  });

  v1.get<{ Params: { id: string }; Querystring: { page: number; count: number } }>(
    "/threads/:id/board", { schema: query({ page, count: count(50, 20) }) },
    async (request) => {
      const groupId = await visibleGroup(keyOf(request), request.params.id);
      return reply(request, await read(keyOf(request), { name: "getListBoard", groupId, page: request.query.page, count: request.query.count }));
    },
  );

  v1.get<{ Params: { id: string } }>("/threads/:id/members/pending", { schema: noQuery }, async (request) => {
    const groupId = await visibleGroup(keyOf(request), request.params.id);
    return reply(request, await read(keyOf(request), { name: "getPendingGroupMembers", groupId }));
  });

  v1.get<{ Params: { id: string }; Querystring: { page: number; count: number } }>(
    "/threads/:id/members/blocked", { schema: query({ page, count: count(50, 50) }) },
    async (request) => {
      const groupId = await visibleGroup(keyOf(request), request.params.id);
      return reply(request, await read(keyOf(request), { name: "getGroupBlockedMember", groupId, page: request.query.page, count: request.query.count }));
    },
  );

  // Link mời cho phép bất kỳ ai vào nhóm: chỉ key phạm vi "tất cả", dù cuộc chat có trong phạm vi key hẹp.
  v1.get<{ Params: { id: string } }>("/threads/:id/link", { schema: noQuery }, async (request) => {
    requireAll(keyOf(request));
    const groupId = await visibleGroup(keyOf(request), request.params.id);
    return reply(request, await read(keyOf(request), { name: "getGroupLinkDetail", groupId }));
  });

  v1.get<{ Querystring: { page: number; count: number } }>("/friends", { schema: query({ page, count: count(200, 100) }) }, async (request) => {
    requireAll(keyOf(request));
    return reply(request, await read(keyOf(request), { name: "getAllFriends", page: request.query.page, count: request.query.count }));
  });

  v1.get<{ Querystring: { page: number; count: number } }>("/friends/aliases", { schema: query({ page, count: count(200, 100) }) }, async (request) => {
    requireAll(keyOf(request));
    return reply(request, await read(keyOf(request), { name: "getAliasList", page: request.query.page, count: request.query.count }));
  });

  v1.get("/friends/sent-requests", { schema: noQuery }, async (request) => {
    requireAll(keyOf(request));
    return reply(request, await read(keyOf(request), { name: "getSentFriendRequest" }));
  });

  // Lời mời đang chờ chủ tài khoản. Zalo trả lẫn gợi ý kết bạn, số điện thoại, ngày sinh: không chuyển ra ngoài.
  v1.get("/friends/received-requests", { schema: noQuery }, async (request) => {
    requireAll(keyOf(request));
    const requests = parseReceived(await read(keyOf(request), { name: "getFriendRecommendations" }));
    if (!requests) throw new ApiError(502, "zalo_error", "Zalo answered in an unknown form");
    return reply(request, requests);
  });

  const SETTINGS = { labels: "getLabels", pinned: "getPinConversations", muted: "getMute", archived: "getArchivedChatList", hidden: "getHiddenConversations" } as const;
  for (const [path, name] of Object.entries(SETTINGS)) {
    v1.get(`/conversations/${path}`, { schema: noQuery }, async (request) => {
      requireAll(keyOf(request));
      const value = await read(keyOf(request), { name });
      // Cuộc chat ẩn: Zalo trả cả mã PIN mở khoá (dạng băm). Không bao giờ chuyển ra ngoài.
      if (name === "getHiddenConversations" && value && typeof value === "object") {
        const rest: Record<string, unknown> = { ...(value as Record<string, unknown>) };
        delete rest.pin;
        return reply(request, rest);
      }
      return reply(request, value);
    });
  }

  // Câu trả lời tự động đang đặt trên Zalo. zca-js ghi là dành cho tài khoản kinh doanh: tài khoản thường có thể nhận 502.
  v1.get("/auto-replies", { schema: noQuery }, async (request) => {
    requireAll(keyOf(request));
    return reply(request, await read(keyOf(request), { name: "getAutoReplyList" }));
  });

  // Sticker: không phải dữ liệu riêng, key nào cũng đọc được. Tìm theo từ khoá, kèm chi tiết để gửi sau này.
  v1.get<{ Querystring: { q: string; limit: number } }>(
    "/stickers", { schema: query({ q: { type: "string", minLength: 1, maxLength: 50 }, limit: count(50, 20) }, ["q"]) },
    async (request) => reply(request, await read(keyOf(request), { name: "searchSticker", keyword: request.query.q, limit: request.query.limit })),
  );

  v1.get<{ Querystring: { ids: string } }>(
    "/stickers/detail", { schema: query({ ids: { type: "string", minLength: 1, maxLength: 400, pattern: "^\\d{1,12}(,\\d{1,12}){0,29}$" } }, ["ids"]) },
    async (request) => reply(request, await read(keyOf(request), { name: "getStickersDetail", stickerIds: request.query.ids.split(",").map(Number) })),
  );
}
