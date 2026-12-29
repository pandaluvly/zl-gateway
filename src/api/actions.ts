// API hàng chờ thao tác thường (spec 2026-12-22 Phần B, B3). Cần key có `can_draft` (bậc Thường như outbox).
// File API DUY NHẤT dùng module actions (test/read-only-source.test.ts). Tạo thao tác không đổi gì trên Zalo; chỉ `run` mới gọi Zalo.
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ActionAutoRepliesBusyError, ActionEarlierWriteError, ActionEveryoneRuleError,
  ActionDisabledError, ActionFailedError, ActionImageMissingError, ActionLabelsBusyError, ActionNeedsConfirmError, ActionNoRecentIncomingError, ActionOtherLabelError, ActionRateLimitError, ActionTooManyDraftsError, ActionService, ActionStateError, ActionTargetError, ActionUnavailableError,
  type ActionStatus,
} from "../actions/index.js";
import { ConfirmationFlow, ConfirmLimitError, ConfirmNoImageError, ConfirmOffError, ConfirmUndeliveredError, PRESS_TEXT } from "../actions/confirm.js";
import { planAutoReply } from "../actions/autoReplies.js";
import { ACTION_NAMES, isActionName, isAutoReplyAction, isLabelAction, parseParams, scopeOf, type ActionName } from "../actions/catalog.js";
import { isCheckedAction, planChecked } from "../actions/checked.js";
import { ALL_SCOPE_ACTIONS, needsAllScope } from "../actions/groups.js";
import { bankAccounts, maskTarget, presentDeclared, presentSaved, readSaved, warnBankAccounts } from "../actions/bank.js";
import { checkImage, isImageAction, MAX_IMAGE_BYTES, saveImage } from "../actions/images.js";
import { PlanError } from "../actions/plan.js";
import { ConfirmTooLongError, isHeavy } from "../actions/heavy.js";
import { lookUpTarget, needsLookup, type StoredTarget } from "../actions/lookup.js";
import { CONFIRM_OFF, type ConfirmSettings } from "../confirm/settings.js";
import type { Answer } from "../confirm/webhook.js";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { ZaloClient, ZaloReadCall } from "../zalo/client.js";
import { ApiError, notFound } from "./errors.js";
import type { ApiKey } from "./keys.js";
import { resolvePoll } from "./messageFile.js";
import { inScope } from "./scope.js";
import type { ZaloReads } from "./zaloReads.js";

const ACTION_ID = /^\d{1,18}$/;
const STATUSES = ["draft", "waiting_confirm", "approved", "done", "failed", "rejected"] as const;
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

export const confirmationPressSchema = {
  type: "object",
  additionalProperties: false,
  required: ["callback_query_id", "callback_data", "user_id", "chat_id"],
  properties: {
    callback_query_id: { type: "string", minLength: 1, maxLength: 64 },
    callback_data: { type: "string", minLength: 1, maxLength: 64 },
    user_id: { type: "string", pattern: "^\\d{1,20}$" },
    chat_id: { type: "string", pattern: "^-?\\d{1,20}$" },
  },
} as const;

export const confirmationAnswerSchema = {
  type: "object",
  additionalProperties: false,
  required: ["code", "answer", "timestamp", "signature"],
  properties: {
    code: { type: "string", pattern: "^[A-Za-z0-9_-]{22}$" },
    answer: { type: "string", enum: ["approve", "decline"] },
    timestamp: { type: "string", pattern: "^\\d{10}$" },
    signature: { type: "string", pattern: "^[0-9a-f]{64}$" },
  },
} as const;

const COLUMNS = `a.id::text AS id, a.thread_id, t.name AS thread_name, t.type AS thread_type, a.action, a.params, a.status,
  a.created_by, a.approved_by, a.approved_at, a.done_at, a.result, a.error, a.created_at,
  a.target AS stored_target, m.msg_id AS m_id, m.msg_type AS m_type, m.attachment AS m_attachment, m.recalled_at AS m_recalled_at,
  left(m.text, 500) AS m_text, m.sender_name AS m_sender_name, m.ts AS m_ts, o.id::text AS o_id, o.kind AS o_kind, left(o.text, 500) AS o_text, o.sent_at AS o_sent_at,
  CASE WHEN jsonb_typeof(a.params->'msg_ids') = 'array' THEN ARRAY(SELECT x.msg_id FROM messages x WHERE x.thread_id = a.thread_id AND x.recalled_at IS NULL
    AND x.msg_id = ANY(ARRAY(SELECT jsonb_array_elements_text(a.params->'msg_ids')))) END AS live_ids`;
// Tin và nháp phải nằm trong chính cuộc chat của thao tác: phạm vi key đã xét theo a.thread_id.
const FROM = `zalo_actions a LEFT JOIN threads t ON t.id = a.thread_id
  LEFT JOIN messages m ON m.msg_id = coalesce(a.params->>'msg_id', a.params->>'poll_msg_id') AND m.thread_id = a.thread_id
  LEFT JOIN outbox o ON o.id = CASE WHEN a.action = 'message.undo' THEN (a.params->>'outbox_id')::bigint END AND o.thread_id = a.thread_id`;

type Row = Record<string, unknown> & {
  stored_target: Record<string, unknown> | null; m_id: string | null; m_type: string | null; m_attachment: unknown; m_recalled_at: unknown; m_text: string | null;
  m_sender_name: string | null; m_ts: unknown; o_id: string | null; o_kind: string | null; o_text: string | null; o_sent_at: unknown; live_ids: string[] | null;
};

/** Thêm `target`: thứ thao tác sẽ đụng tới, do gateway tự tra (không phải lời app khai), để người bấm biết mình duyệt gì. */
function present(row: Row, key: ApiKey): Record<string, unknown> {
  const { stored_target: stored, m_id, m_type, m_attachment, m_recalled_at, m_text, m_sender_name, m_ts, o_id, o_kind, o_text, o_sent_at, live_ids, ...item } = row;
  let target: Record<string, unknown> | null = stored;
  if (m_id !== null) {
    const recalled = m_recalled_at !== null;
    const poll = recalled ? null : resolvePoll({ msg_id: m_id, type: m_type, attachment: m_attachment, recalled_at: m_recalled_at });
    target = m_type === "group.poll"
      ? { kind: "poll", question: poll?.question ?? null, options: stored?.options ?? [], recalled }
      : { kind: "message", type: m_type, text: recalled ? null : m_text, sender_name: m_sender_name, ts: m_ts, recalled };
  } else if (o_id !== null) {
    target = { kind: "draft", draft_kind: o_kind, text: o_text, sent_at: o_sent_at };
  }
  // Tin đã thu hồi hay không còn trong DB: không đưa ra bản chữ lưu kèm nháp. `own_message`: dạng cũ của ngày 28/12/2026.
  if (target?.kind === "own_message") target = { ...target, text: null };
  if (target?.kind === "messages" && Array.isArray(target.items)) {
    const live = new Set(live_ids ?? []);
    target = { ...target, items: target.items.map((message: { msg_id: string }) => live.has(message.msg_id) ? { ...message, recalled: false } : { ...message, text: null, recalled: true }) };
  }
  // Nháp nhóm do key khác tạo có thể mang tên chat riêng: key hẹp chỉ thấy mã người.
  if (target?.kind === "group" && !key.scope.all && item.created_by !== key.name) {
    const result = item.result as Record<string, unknown> | null;
    return { ...item, target: { ...target, people: unnamed(target.people) },
      result: result && { ...result, ...(result.done ? { done: unnamed(result.done) } : {}), ...(result.not_done ? { not_done: unnamed(result.not_done) } : {}) } };
  }
  // Ngày sinh, tiểu sử của chủ tài khoản: chỉ key được làm việc nặng mới thấy.
  if (target?.kind === "profile" && !key.canManage) return { ...item, params: {}, target: { kind: "profile" } };
  // Số tài khoản ngân hàng đầy đủ chỉ có trong tin xác nhận.
  if (target?.kind === "bank") return { ...item, target: key.canManage ? maskTarget(target) : { kind: "bank" } };
  return { ...item, target };
}
const unnamed = (people: unknown): unknown => Array.isArray(people) ? people.map((person: object) => ({ ...person, name: null })) : people;

/** Thao tác cả tài khoản (thread rỗng), thao tác nhãn, thêm người và link nhóm chỉ hiện cho key phạm vi tất cả; thao tác của cuộc chat theo phạm vi key. */
const visible = (key: ApiKey, params: unknown[]): string =>
  key.scope.all ? "true" : `(a.thread_id IS NOT NULL AND a.action NOT LIKE 'label.%' AND a.action <> ALL($${params.push(ALL_SCOPE_ACTIONS)}::text[]) AND ${inScope(key.scope, "a.thread_id", params)})`;

export function registerActionRoutes(v1: FastifyInstance, pool: Pool, keyOf: (request: FastifyRequest) => ApiKey, zaloClient: () => ZaloClient | null, reads: ZaloReads,
  confirm: ConfirmSettings = CONFIRM_OFF, confirmFetch?: typeof fetch): void {
  const service = new ActionService(pool, zaloClient);
  warnBankAccounts(process.env);
  const flow = new ConfirmationFlow(pool, service, confirm, reads, zaloClient, confirmFetch);

  // Thao tác đang chạy dở khi gateway sập: lúc khởi động và mỗi 10 phút. Lỗi chỉ log.
  const sweep = async (): Promise<void> => {
    try {
      const closed = await service.closeInterrupted();
      await service.clearLabelBackups();
      await service.clearImages();
      if (closed) logger.warn("interrupted zalo actions closed", { closed });
    } catch (error) {
      logger.warn("could not close interrupted zalo actions", { code: errorCode(error) ?? null });
    }
  };
  let sweepTimer: NodeJS.Timeout | undefined;
  v1.addHook("onReady", async () => {
    await sweep();
    sweepTimer = setInterval(() => void sweep(), 10 * 60_000);
    sweepTimer.unref();
    flow.start();
  });
  v1.addHook("onClose", async () => {
    if (sweepTimer) clearInterval(sweepTimer);
    await flow.stop();
  });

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

  const requireManage = (key: ApiKey): void => {
    if (!key.canManage) throw new ApiError(403, "forbidden", "This action needs a key with the manage permission");
    if (flow.channel === "off") throw new ApiError(409, "confirm_off", "This action needs the account owner to confirm; set CONFIRM_CHANNEL first");
  };

  const visibleItem = async (key: ApiKey, id: string) => {
    if (!ACTION_ID.test(id)) throw notFound();
    const params: unknown[] = [id];
    const result = await pool.query<Row>(
      `SELECT ${COLUMNS} FROM ${FROM} WHERE a.id = $1::bigint AND ${visible(key, params)}`, params);
    if (!result.rows[0]) throw notFound();
    return present(result.rows[0], key);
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
      if (isHeavy(action)) requireManage(key);
      const scope = scopeOf(action);
      let chat: { id: string; type: "group" | "user" } | null = null;
      if (scope === "account") {
        if (thread !== undefined) throw new ApiError(400, "invalid_params", `${action} is for the whole account; leave thread_id out`);
        if (!key.scope.all) throw new ApiError(403, "forbidden", "Only a key that sees every chat can change account settings");
      } else {
        if (thread === undefined) throw new ApiError(400, "invalid_params", `${action} needs thread_id`);
        if (isLabelAction(action) && !key.scope.all) throw new ApiError(403, "forbidden", "Only a key that sees every chat can change labels");
        if (needsAllScope(action) && !key.scope.all) throw new ApiError(403, "forbidden", "Only a key that sees every chat can bring people into a group or change its link");
        const params: unknown[] = [thread];
        const found = await pool.query<{ type: "group" | "user" }>(`SELECT t.type FROM threads t WHERE t.id = $1 AND ${inScope(key.scope, "t.id", params)}`, params);
        const row = found.rows[0];
        if (!row) throw notFound();
        chat = { id: thread, type: row.type };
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
      // Nhắc hẹn, ghi chú, lựa chọn poll: gateway không lưu nên hỏi Zalo, qua hàng đợi và trần đọc của key.
      let target: StoredTarget | null = null;
      if (chat && needsLookup(action)) {
        const found = typeof p.poll_msg_id === "string"
          ? await pool.query<{ msg_id: string; type: string | null; attachment: unknown; recalled_at: unknown }>(
            "SELECT msg_id, msg_type AS type, attachment, recalled_at FROM messages WHERE msg_id = $1 AND thread_id = $2", [p.poll_msg_id, chat.id])
          : null;
        const poll = found?.rows[0] ? resolvePoll(found.rows[0]) : null;
        const looked = await lookUpTarget(action, p, chat, poll ? Number(poll.poll_id) : null, (call) => reads(key, call));
        if (!looked) throw new ApiError(400, "invalid_params", "Zalo does not list this reminder, note, poll option or label (reminders and notes: only the first 50 of this chat are checked)");
        if (looked.labels?.otherLabel && p.replace !== true) throw new ApiError(409, "has_other_label", "This chat already has another label; use replace: true to move it");
        target = looked.target;
      }
      if (isCheckedAction(action)) {
        const ownId = zaloClient()?.getOwnId();
        if (!ownId) throw new ApiError(503, "zalo_unavailable", "Zalo session is not ready");
        try {
          const read = (call: ZaloReadCall) => reads(key, call, { fresh: true });
          target = (await planChecked(action, p, chat, { ...service.planDeps(), read, peopleOf: service.peopleOf(key.scope.all), ownId })).target;
        } catch (error) {
          if (error instanceof PlanError) throw new ApiError(error.code === "invalid_params" ? 400 : 409, error.code, error.message);
          throw error;
        }
      }
      if (isAutoReplyAction(action)) {
        if (Array.isArray(p.thread_ids)) {
          const known = await pool.query("SELECT 1 FROM threads WHERE id = ANY($1::text[]) AND type = 'user'", [p.thread_ids]);
          if (known.rows.length !== p.thread_ids.length) throw new ApiError(400, "invalid_params", "thread_ids must be private chats the gateway knows");
        }
        const plan = await planAutoReply(action, p, await reads(key, { name: "getAutoReplyList" }), service.namesOf);
        if (!plan) throw new ApiError(400, "invalid_params", "Zalo does not list this auto-reply, or it has hidden characters or a form the gateway cannot keep (a rule that is not daily can only be deleted)");
        if (plan.otherEveryone) throw new ApiError(409, "everyone_rule_on", "Another auto-reply for everyone is already on; turn it off first");
        target = plan.target;
      }
      let created;
      try {
        created = await service.create(thread ?? null, action, p, key.name, target);
      } catch (error) {
        if (error instanceof ActionTooManyDraftsError) throw new ApiError(429, "too_many_drafts", error.message);
        throw error;
      }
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
      const result = await pool.query<Row>(
        `SELECT ${COLUMNS} FROM ${FROM}
         WHERE ${where.join(" AND ")} ORDER BY a.created_at DESC, a.id DESC LIMIT $${params.push(limit)}`,
        params,
      );
      request.rowsReturned = result.rows.length;
      return { data: result.rows.map((row) => present(row, keyOf(request))) };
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
      await flow.cancelled(id);
    } catch (error) {
      if (error instanceof ActionStateError) throw new ApiError(409, "invalid_state", "Only a draft or waiting action can be rejected");
      throw error;
    }
    request.rowsReturned = 1;
    return visibleItem(key, id);
  });

  // Ảnh JPEG thô cho nháp đổi ảnh; tải lại thì thay ảnh cũ. Plugin con riêng để chỉ route này nhận image/jpeg.
  void v1.register(async (raw) => {
    raw.removeAllContentTypeParsers();
    raw.addContentTypeParser("image/jpeg", { parseAs: "buffer", bodyLimit: MAX_IMAGE_BYTES }, (_request, body, done) => done(null, body));
    raw.put<{ Params: { id: string } }>("/actions/:id/image", { preValidation, bodyLimit: MAX_IMAGE_BYTES, schema: { querystring: empty } }, async (request) => {
      const key = keyOf(request);
      requireManage(key);
      const { id } = request.params;
      const item = await visibleItem(key, id) as { action: string; created_by: string | null };
      if (!isImageAction(item.action)) throw new ApiError(400, "invalid_request", "This action does not take a picture");
      if (item.created_by !== key.name) throw new ApiError(403, "forbidden", "Only the key that created this draft can set its picture");
      if (!Buffer.isBuffer(request.body)) throw new ApiError(400, "invalid_request", "Send the picture as image/jpeg");
      let saved: boolean;
      try {
        saved = await saveImage(pool, id, checkImage(request.body));
      } catch (error) {
        if (error instanceof PlanError) throw new ApiError(400, "invalid_params", error.message);
        throw error;
      }
      if (!saved) throw new ApiError(409, "invalid_state", "The picture can only be set on a draft");
      request.rowsReturned = 1;
      return visibleItem(key, id);
    });
  });

  // Mã để tạo `bank_card.*`, `bank_account.*`. Số tài khoản chỉ hiện 4 số cuối.
  v1.get("/bank-accounts", { preValidation, schema: { querystring: empty } }, async (request) => {
    const key = keyOf(request);
    requireManage(key);
    if (!key.scope.all) throw new ApiError(403, "forbidden", "Only a key that sees every chat can read bank accounts");
    const declared = bankAccounts(process.env);
    if (!declared) throw new ApiError(409, "not_supported", "Bank actions are off: BANK_ACCOUNTS is not set or not valid");
    const saved = await readSaved((call) => reads(key, call));
    if (!saved) throw new ApiError(502, "zalo_error", "Zalo did not list the saved bank accounts in a form the gateway understands");
    request.rowsReturned = saved.length;
    return { declared: declared.map(presentDeclared), saved: saved.map(presentSaved) };
  });

  const askOwner = async (id: string, key: ApiKey) => {
    try {
      return await flow.request(id, key);
    } catch (error) {
      if (error instanceof ConfirmOffError) throw new ApiError(409, "confirm_off", error.message);
      if (error instanceof ActionDisabledError) throw new ApiError(409, "send_disabled", "Zalo actions are turned off; the action is unchanged");
      if (error instanceof ActionStateError) throw new ApiError(409, "invalid_state", "Only a draft action can run");
      if (error instanceof ActionTargetError) throw new ApiError(409, "target_gone", error.message);
      if (error instanceof ActionImageMissingError) throw new ApiError(409, "image_required", error.message);
      if (error instanceof ConfirmNoImageError) throw new ApiError(409, "confirm_no_image", error.message);
      if (error instanceof ConfirmTooLongError) throw new ApiError(409, "too_long_to_confirm", error.message);
      if (error instanceof ConfirmLimitError) throw new ApiError(429, "rate_limited", error.message);
      if (error instanceof ActionUnavailableError) throw new ApiError(503, "zalo_unavailable", error.message);
      if (error instanceof ConfirmUndeliveredError) throw new ApiError(503, "confirm_unavailable", error.message);
      throw error;
    }
  };

  // App đang đọc bot chuyển nguyên lượt bấm nút về đây (CONFIRM_TELEGRAM_RECEIVE=relay). Mã dùng một lần nằm trong callback_data.
  v1.post<{ Body: { callback_query_id: string; callback_data: string; user_id: string; chat_id: string } }>(
    "/confirmations",
    { preValidation: async (request) => { if (!keyOf(request).canManage) throw new ApiError(403, "forbidden", "This key cannot forward confirmations"); },
      schema: { body: confirmationPressSchema } },
    async (request) => {
      if (!flow.relays) throw new ApiError(409, "confirm_off", "The gateway does not take forwarded presses (CONFIRM_CHANNEL=telegram and CONFIRM_TELEGRAM_RECEIVE=relay)");
      const { callback_query_id: callbackId, callback_data: data, user_id: user, chat_id: chat } = request.body;
      const result = await flow.relayed(callbackId, data, user, chat);
      request.rowsReturned = 1;
      return { result, message: PRESS_TEXT[result] };
    },
  );

  // App cầu nối trả lời thay chủ tài khoản (CONFIRM_CHANNEL=webhook). Không dùng key: app xin việc có key, nên key không chứng minh được gì;
  // khoá CONFIRM_WEBHOOK_SECRET thì chỉ app cầu nối có.
  v1.post<{ Body: Answer }>("/confirmations/answer", { config: { signed: true }, schema: { body: confirmationAnswerSchema } }, async (request) => {
    const result = await flow.answered(request.body);
    if (result === "closed") throw notFound();
    if (result === "forbidden") throw new ApiError(401, "bad_signature", "The signature is wrong or older than 5 minutes");
    return { result, message: PRESS_TEXT[result] };
  });

  v1.post<{ Params: { id: string }; Body: { confirm: true } }>(
    "/actions/:id/run",
    { preValidation: runPreValidation, schema: { body: runSchema } },
    async (request, reply) => {
      const key = keyOf(request);
      const { id } = request.params;
      const item = await visibleItem(key, id);
      if (isHeavy(item.action as ActionName)) {
        requireManage(key);
        const asked = await askOwner(id, key);
        request.rowsReturned = 1;
        // Không trả mã xác nhận: app không tự đồng ý thay chủ tài khoản được.
        return reply.code(202).send({ ...await visibleItem(key, id), confirm: { channel: asked.channel, expires_at: asked.expires_at } });
      }
      try {
        await service.run(id, key.name, (call) => reads(key, call, { fresh: true }));
      } catch (error) {
        if (error instanceof ActionDisabledError) throw new ApiError(409, "send_disabled", "Zalo actions are turned off; the action is unchanged");
        if (error instanceof ActionStateError) throw new ApiError(409, "invalid_state", "Only a draft action can run");
        if (error instanceof ActionNeedsConfirmError) throw new ApiError(409, "needs_confirm", error.message);
        if (error instanceof ActionTargetError) throw new ApiError(409, "target_gone", error.message);
        if (error instanceof ActionNoRecentIncomingError) throw new ApiError(409, "no_recent_incoming", error.message);
        if (error instanceof ActionEveryoneRuleError) throw new ApiError(409, "everyone_rule_on", error.message);
        if (error instanceof ActionAutoRepliesBusyError) throw new ApiError(503, "auto_replies_busy", error.message);
        if (error instanceof ActionEarlierWriteError) throw new ApiError(503, "earlier_write_pending", error.message);
        if (error instanceof ActionLabelsBusyError) throw new ApiError(503, "labels_busy", error.message);
        if (error instanceof ActionOtherLabelError) throw new ApiError(409, "has_other_label", error.message);
        if (error instanceof ActionRateLimitError) throw new ApiError(429, "rate_limited", error.message);
        if (error instanceof ActionUnavailableError) throw new ApiError(503, "zalo_unavailable", error.message);
        if (error instanceof ActionFailedError) {
          return reply.code(502).send({ error: error.unknown
            ? { code: "result_unknown", message: "Zalo may or may not have done this; check in Zalo before creating it again" }
            : { code: "action_failed", message: "Zalo did not accept the action" }, item: await visibleItem(key, id) });
        }
        throw error;
      }
      request.rowsReturned = 1;
      return visibleItem(key, id);
    },
  );
}
