// Hàng chờ thao tác thường (spec 2026-12-22 Phần B, B3). Chỉ src/api/actions.ts được nạp module này (test/read-only-source.test.ts).
// Mỗi thao tác chạy đúng một lần, sau một lần gọi `run` riêng (confirm: true); không tự thử lại.
import type { Pool, PoolClient } from "pg";
import { isRecentIncomingRequired, readSendMode } from "../config.js";
import { errorCode, isNetworkError } from "../errors.js";
import { logger } from "../logger.js";
import { resolvePoll } from "../api/messageFile.js";
import type { ZaloActionCall, ZaloClient, ZaloThreadKind } from "../zalo/client.js";
import { hasRecentIncoming } from "../recentIncoming.js";
import { PARAMS_HASH_SQL } from "../confirm/store.js";
import { checkAutoReply, isStop, planAutoReply, type AutoReplyPlan, type NamesOf } from "./autoReplies.js";
import { isAutoReplyAction, isLabelAction, isOutward, MUTE_DURATIONS, REACTION_ICONS, REMINDER_REPEAT, type ActionName } from "./catalog.js";
import type { LastMessage, MessageOf } from "./account.js";
import { bankAccounts, type OwnCards } from "./bank.js";
import { clearImages, isImageAction, loadImage } from "./images.js";
import { isCheckedAction, planChecked, writeKeyOf } from "./checked.js";
import type { FriendTarget } from "./friends.js";
import { isGroupAction, type GroupTarget } from "./groups.js";
import type { MessagesOf, StoredMessage } from "./messages.js";
import { callsOf, PlanError, type CallOutcome, type CheckError, type PeopleOf } from "./plan.js";
import { isHeavy } from "./heavy.js";
import { parseLabels, sameLabels, type LabelSet } from "./labels.js";
import { lookUpTarget, needsLookup, sameTarget, type LookupResult, type StoredTarget, type ZaloLookup } from "./lookup.js";

export type ActionStatus = "draft" | "waiting_confirm" | "approved" | "done" | "failed" | "rejected";
export type ActionItem = {
  id: string; thread_id: string | null; action: ActionName; params: Record<string, unknown>; status: ActionStatus;
  created_by: string | null; approved_by: string | null; approved_at: Date | null; done_at: Date | null;
  result: unknown; error: string | null; created_at: Date;
};

/** Trần riêng với trần gửi tin (spec B3): 30 thao tác mỗi 10 phút, 200 mỗi ngày. Mỗi lần Zalo tối đa 20 giây. */
export const ACTION_LIMITS = Object.freeze({ perShortWindow: 30, shortWindowMinutes: 10, perDay: 200, timeoutMs: 20_000, openDrafts: 100, stuckMinutes: 10 });
/** Kết quả Zalo trả lưu tối đa chừng này byte JSON; dài hơn thì chỉ ghi là đã cắt. */
const MAX_RESULT_BYTES = 16 * 1024;
const RUN_LOCK = "zalo_gateway_actions_run";
const RETURNING = "id::text AS id, thread_id, action, params, status, created_by, approved_by, approved_at, done_at, result, error, created_at";

export class ActionDisabledError extends Error {
  override readonly name = "ActionDisabledError";
  constructor() { super("Zalo actions are turned off (SEND_MODE is not approve)"); }
}
export class ActionStateError extends Error {
  override readonly name = "ActionStateError";
  constructor(readonly id: string, readonly operation: "run" | "reject") { super(`action ${id} cannot ${operation} in its current state`); }
}
/** Thứ thao tác trỏ tới không còn dùng được (tin bị thu hồi, chưa thấy tin gateway gửi…): không chạy, giữ nháp. */
export class ActionTargetError extends Error {
  override readonly name = "ActionTargetError";
  constructor(message: string) { super(message); }
}
/** Cuộc chat không có ai nhắn trong 30 ngày: không chủ động làm việc người khác thấy. Giữ nháp. */
export class ActionNoRecentIncomingError extends Error {
  override readonly name = "ActionNoRecentIncomingError";
  constructor() { super("This chat has no message from anyone else in the last 30 days"); }
}
/** Nhóm đang ở nhãn khác mà không có `replace: true`. Giữ nháp. */
export class ActionOtherLabelError extends Error {
  override readonly name = "ActionOtherLabelError";
  constructor() { super("This chat already has another label; use replace: true to move it"); }
}
/** Đổi ảnh mà nháp chưa có ảnh. Giữ nháp. */
export class ActionImageMissingError extends Error {
  override readonly name = "ActionImageMissingError";
  constructor() { super("Upload the picture first: PUT /v1/actions/{id}/image"); }
}
/** Một lần ghi nhãn trước đó hết giờ mà chưa ngã ngũ: đọc lúc này có thể ra bản cũ rồi ghi đè mất thay đổi. Giữ nháp. */
export class ActionLabelsBusyError extends Error {
  override readonly name = "ActionLabelsBusyError";
  constructor() { super("An earlier label change has not finished on Zalo yet; try again later"); }
}
/** Như trên, cho trả lời tự động. Tắt và xoá luật thì không bị chặn. */
export class ActionAutoRepliesBusyError extends Error {
  override readonly name = "ActionAutoRepliesBusyError";
  constructor() { super("An earlier auto-reply change has not finished on Zalo yet; try again later"); }
}
/** Lần ghi trước đó trên cùng nhóm, cùng người, cùng cuộc chat hay cùng hồ sơ hết giờ mà chưa ngã ngũ: đọc lúc này có thể ra bản cũ. */
export class ActionEarlierWriteError extends Error {
  override readonly name = "ActionEarlierWriteError";
  constructor() { super("An earlier change to this group, person, chat or profile has not finished on Zalo yet; try again later"); }
}
/** Đã có một luật nhắn tất cả mọi người đang bật. */
export class ActionEveryoneRuleError extends Error {
  override readonly name = "ActionEveryoneRuleError";
  constructor() { super("Another auto-reply for everyone is already on; turn it off first"); }
}
/** Đã ghi lên Zalo nhưng đọc lại không khớp, hoặc không đọc lại được. */
class ReadBackError extends Error {
  override readonly name = "ReadBackError";
  constructor(readonly check: "labels_mismatch" | "labels_unverified" | "auto_reply_mismatch" | "auto_reply_unverified" | CheckError) { super(check); }
}
/** Việc nặng mà gọi chạy thẳng, không qua xác nhận của chủ tài khoản. */
export class ActionNeedsConfirmError extends Error {
  override readonly name = "ActionNeedsConfirmError";
  constructor() { super("This action runs only after the account owner confirms it"); }
}
/** Chủ tài khoản đã đồng ý đúng nội dung có băm này. Chỉ src/actions/confirm.ts tạo. */
export type Confirmed = Readonly<{ paramsHash: string }>;
export class ActionTooManyDraftsError extends Error {
  override readonly name = "ActionTooManyDraftsError";
  constructor() { super(`This key already has ${ACTION_LIMITS.openDrafts} draft actions; run or reject some first`); }
}
export class ActionRateLimitError extends Error {
  override readonly name = "ActionRateLimitError";
  constructor(readonly window: "10m" | "24h") { super(`Action limit reached for the last ${window}`); }
}
export class ActionUnavailableError extends Error {
  override readonly name = "ActionUnavailableError";
  constructor() { super("The Zalo listener is not connected"); }
}
export class ActionFailedError extends Error {
  override readonly name = "ActionFailedError";
  constructor(readonly item: ActionItem) { super(`action ${item.id} failed: ${item.error}`); }
  /** Hết giờ hay đứt mạng: Zalo có thể đã nhận. Người bấm phải xem trên Zalo trước khi tạo lại. */
  get unknown(): boolean { return /^(timeout_unknown|network|[a-z_]+_(mismatch|unverified))$/.test(this.item.error ?? ""); }
}

/** Mã lỗi ngắn cho cột `error`: không chép message của Zalo. */
function actionErrorCode(error: unknown): string {
  if (error instanceof Error && error.message === "zalo_action_timeout") return "timeout_unknown";
  if (error instanceof ReadBackError) return error.check;
  if (isNetworkError(error)) return "network";
  const code = errorCode(error);
  if (code !== undefined && /^-?\d{1,6}$/.test(code)) return `zalo_${code}`;
  return "action_failed";
}

/** Kết quả Zalo trả, gọn lại để lưu: dài quá thì chỉ ghi đã cắt. */
// Trả chuỗi JSON: node-pg gửi mảng JS thành mảng Postgres chứ không phải jsonb.
function storedResult(results: readonly unknown[]): string {
  const value = results.length === 1 ? results[0] : results;
  try {
    const json = JSON.stringify(value ?? null) ?? "null";
    return Buffer.byteLength(json) <= MAX_RESULT_BYTES ? json : JSON.stringify({ truncated: true });
  } catch {
    return JSON.stringify({ unreadable: true });
  }
}

/** Đã có lệnh chạy xong rồi mới lỗi: phải để lại dấu, kể cả khi Zalo trả rỗng, để không ai hiểu nhầm là chưa làm gì. */
function partialResult(results: readonly unknown[]): string {
  const stored = storedResult(results);
  return stored === "null" ? JSON.stringify({ completed_calls: results.length }) : stored;
}

const ms = (value: unknown): number => Date.parse(String(value));

/** Người đã hiện trong tin xác nhận, kèm tên lúc đó. */
const shownPeople = (target: unknown): readonly { id: string; name: string | null }[] => {
  const stored = target as Partial<GroupTarget> & Partial<FriendTarget> | null;
  return stored?.people ?? (stored?.person ? [stored.person] : []);
};

type Target = Readonly<{ id: string; type: ZaloThreadKind }>;
type MessageRow = { msg_id: string; cli_msg_id: string | null; sender_uid: string | null; type: string | null; attachment: unknown; recalled_at: Date | null };

export class ActionService {
  /** Thao tác nhãn chạy lần lượt: đọc cả bộ, sửa, ghi đè. Hàng đợi trong tiến trình là đủ vì chỉ một tiến trình giữ phiên Zalo. */
  private labelQueue: Promise<unknown> = Promise.resolve();
  /** Lần ghi nhãn chưa ngã ngũ. Hết 20 giây thì thao tác kết thúc nhưng zca-js không huỷ được request, nó vẫn có thể tới Zalo. */
  private labelWrite: Promise<unknown> | null = null;
  /** Như trên, cho trả lời tự động: trần một luật `everyone` chỉ đúng khi các lần ghi không chồng nhau. Là tập hợp vì tắt và xoá được ghi khi lần trước còn treo. */
  private autoReplyQueue: Promise<unknown> = Promise.resolve();
  private aliasQueue: Promise<unknown> = Promise.resolve();
  private readonly autoReplyWrites = new Set<Promise<unknown>>();

  /** Lần ghi nặng chưa ngã ngũ, theo thứ nó đổi (`group:<mã>`, `friend:<mã>`, `conversation:<mã>`, `profile`). */
  private readonly heavyWrites = new Map<string, Set<Promise<unknown>>>();

  constructor(private readonly database: Pool, private readonly client: () => ZaloClient | null, private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly timeoutMs: number = ACTION_LIMITS.timeoutMs, private readonly recheckMs = 5_000,
    private readonly batchPauseMs = 400, private readonly cardWaitMs = 20_000) {}

  async create(threadId: string | null, action: ActionName, params: Record<string, unknown>, createdBy: string, target: StoredTarget | null = null): Promise<ActionItem> {
    const result = await this.database.query<ActionItem>(
      `INSERT INTO zalo_actions (thread_id, action, params, created_by, target)
       SELECT $1, $2, $3, $4, $5 WHERE (SELECT count(*) FROM zalo_actions WHERE created_by = $4 AND status = 'draft') < $6 RETURNING ${RETURNING}`,
      [threadId, action, JSON.stringify(params), createdBy, target ? JSON.stringify(target) : null, ACTION_LIMITS.openDrafts],
    );
    if (!result.rows[0]) throw new ActionTooManyDraftsError();
    return result.rows[0];
  }

  /** Thao tác đang chạy thì gateway sập: không biết Zalo đã nhận chưa, không chạy lại, chỉ ghi rõ. */
  async closeInterrupted(): Promise<number> {
    const result = await this.database.query(
      "UPDATE zalo_actions SET status='failed', error='interrupted_unknown', done_at=now() WHERE status='approved' AND approved_at < now() - make_interval(mins => $1)",
      [ACTION_LIMITS.stuckMinutes]);
    return result.rowCount ?? 0;
  }

  /** Bản lưu bộ nhãn quá 30 ngày. */
  async clearLabelBackups(): Promise<number> {
    return (await this.database.query("DELETE FROM label_backups WHERE created_at < now() - interval '30 days'")).rowCount ?? 0;
  }

  /**
   * Đọc lại từ Zalo thứ thao tác trỏ tới. Ở NGOÀI khoá vì hàng đợi đọc chậm (≥ 3 giây mỗi lần); tham số nháp không sửa được
   * nên kết quả vẫn đúng với dòng sẽ khoá sau đó.
   */
  private async lookUpAgain(id: string, read: ZaloLookup, from: ActionStatus): Promise<LookupResult | null> {
    const found = await this.database.query<{ action: ActionName; params: Record<string, unknown>; target: unknown; thread_id: string | null; thread_type: ZaloThreadKind | null;
      msg_id: string | null; type: string | null; attachment: unknown; recalled_at: Date | null }>(
      `SELECT a.action, a.params, a.target, a.thread_id, t.type AS thread_type, m.msg_id, m.msg_type AS type, m.attachment, m.recalled_at
       FROM zalo_actions a LEFT JOIN threads t ON t.id = a.thread_id
       LEFT JOIN messages m ON m.msg_id = a.params->>'poll_msg_id' AND m.thread_id = a.thread_id
       WHERE a.id = $1 AND a.status = $2`, [id, from]);
    const row = found.rows[0];
    if (!row) throw new ActionStateError(id, "run");
    if (isAutoReplyAction(row.action)) {
      // Xem trước khi đọc: lần ghi treo ngã ngũ trong lúc đang đọc thì bản đọc được vẫn có thể là bản cũ.
      const force = this.autoReplyWrites.size > 0;
      const plan = await planAutoReply(row.action, row.params, await read({ name: "getAutoReplyList" }), this.namesOf, { force });
      if (!plan) throw new ActionTargetError("Zalo no longer lists this auto-reply, or it has a form the gateway cannot keep");
      // Tắt thì luôn được, kể cả khi luật vừa bị sửa: gửi lại đúng nội dung mới nhất, chỉ đổi thành tắt.
      if (row.action !== "auto_reply.disable" && !sameTarget(row.target, plan.target)) throw new ActionTargetError("The auto-reply changed on Zalo after this draft was made; create a new draft");
      if (plan.otherEveryone) throw new ActionEveryoneRuleError();
      return { target: plan.target, autoReply: plan };
    }
    if (isCheckedAction(row.action)) {
      const ownId = this.client()?.getOwnId();
      if (!ownId) throw new ActionUnavailableError();
      if (isGroupAction(row.action) && row.action !== "group.create" && (!row.thread_id || row.thread_type !== "group")) throw new ActionTargetError("This action is only for groups");
      const writeKey = writeKeyOf(row.action, row.params, row.thread_id);
      // Xem trước khi đọc, như trả lời tự động.
      if (this.heavyWrites.has(writeKey)) throw new ActionEarlierWriteError();
      try {
        // Tên giữ như chủ tài khoản đã đọc trong tin xác nhận.
        const shown = new Map(shownPeople(row.target).map((person) => [person.id, person.name]));
        const peopleOf: PeopleOf = async (uids) => new Map([...await this.peopleOf(false)(uids)].map(([id, name]) => [id, shown.get(id) ?? name]));
        const chat = row.thread_id && row.thread_type ? { id: row.thread_id, type: row.thread_type } : null;
        const image = await this.imageOf(id, row.action);
        const plan = await planChecked(row.action, row.params, chat, { ...this.planDeps(), read, peopleOf, image, ownId, stored: row.target, running: true, recheckMs: this.recheckMs, cardWaitMs: this.cardWaitMs });
        // `call` null: Zalo đã đúng như muốn, không ghi gì nên không cần so.
        if (callsOf(plan).length > 0 && !sameTarget(row.target, plan.target)) throw new ActionTargetError("The group, person, chat or profile changed on Zalo after this draft was made; create a new draft");
        return { target: plan.target, checked: plan };
      } catch (error) {
        if (error instanceof PlanError) throw new ActionTargetError(error.message);
        throw error;
      }
    }
    if (!needsLookup(row.action)) return null;
    if (!row.thread_id || !row.thread_type) throw new ActionTargetError("This action needs a chat");
    if (row.msg_id && row.recalled_at) throw new ActionTargetError("The message is gone or was recalled");
    const poll = row.msg_id ? resolvePoll({ msg_id: row.msg_id, type: row.type, attachment: row.attachment, recalled_at: row.recalled_at }) : null;
    const now = await lookUpTarget(row.action, row.params, { id: row.thread_id, type: row.thread_type }, poll ? Number(poll.poll_id) : null, read);
    if (!now) throw new ActionTargetError("Zalo no longer lists this item in this chat");
    if (!sameTarget(row.target, now.target)) throw new ActionTargetError("The item changed on Zalo after this draft was made; create a new draft");
    return now;
  }

  /**
   * Đọc lại nhóm, người, cuộc chat hay hồ sơ ngay trước khi hỏi chủ tài khoản: nháp có thể đã nằm đó nhiều ngày, mà tin xác nhận phải nói đúng lúc này.
   * Chỉ đổi `target`, và chỉ khi còn là nháp.
   */
  async refreshTarget(id: string, read: ZaloLookup, chatNames: boolean): Promise<void> {
    // Key tạo nháp đọc lại được nháp của nó: tên chat riêng chỉ ghi vào khi key đó cũng thấy tất cả.
    const found = await this.database.query<{ action: ActionName; params: Record<string, unknown>; thread_id: string | null; thread_type: ZaloThreadKind | null; creator_all: boolean }>(
      `SELECT a.action, a.params, a.thread_id, t.type AS thread_type, coalesce(k.scope_all, false) AS creator_all
       FROM zalo_actions a LEFT JOIN api_keys k ON k.name = a.created_by LEFT JOIN threads t ON t.id = a.thread_id WHERE a.id = $1 AND a.status = 'draft'`, [id]);
    const row = found.rows[0];
    if (!row || !isCheckedAction(row.action)) return;
    const ownId = this.client()?.getOwnId();
    if (!ownId) throw new ActionUnavailableError();
    try {
      const chat = row.thread_id && row.thread_type ? { id: row.thread_id, type: row.thread_type } : null;
      const image = await this.imageOf(id, row.action);
      const { target } = await planChecked(row.action, row.params, chat, { ...this.planDeps(), read, peopleOf: this.peopleOf(chatNames && row.creator_all), image, ownId });
      await this.database.query("UPDATE zalo_actions SET target = $2 WHERE id = $1 AND status = 'draft'", [id, JSON.stringify(target)]);
    } catch (error) {
      if (error instanceof PlanError) throw new ActionTargetError(error.message);
      throw error;
    }
  }

  async reject(id: string): Promise<ActionItem> {
    const result = await this.database.query<ActionItem>(`UPDATE zalo_actions SET status='rejected' WHERE id=$1 AND status IN ('draft', 'waiting_confirm') RETURNING ${RETURNING}`, [id]);
    if (!result.rows[0]) throw new ActionStateError(id, "reject");
    return result.rows[0];
  }

  /**
   * Chạy một thao tác, đúng một lần. Thứ tự: SEND_MODE → đọc lại từ Zalo (nhắc hẹn, ghi chú, poll) → khoá → còn `draft` → đọc lại thứ nó trỏ tới (trong khoá)
   * → có người nhắn trong 30 ngày (thao tác người khác thấy) → trần 30/10 phút và 200/ngày → có phiên Zalo → `approved` → gọi Zalo → `done` hoặc `failed`.
   */
  async run(id: string, approvedBy: string, read: ZaloLookup, confirmed: Confirmed | null = null): Promise<ActionItem> {
    const found = await this.database.query<{ action: ActionName }>("SELECT action FROM zalo_actions WHERE id = $1", [id]);
    if (found.rows[0] && isHeavy(found.rows[0].action) && !confirmed) throw new ActionNeedsConfirmError();
    if (found.rows[0] && isAutoReplyAction(found.rows[0].action)) {
      const { action } = found.rows[0];
      const turn = this.autoReplyQueue.then(() => {
        if (this.autoReplyWrites.size > 0 && !isStop(action)) throw new ActionAutoRepliesBusyError();
        return this.runNow(id, approvedBy, read, confirmed);
      });
      this.autoReplyQueue = turn.catch(() => undefined);
      return turn;
    }
    if (found.rows[0]?.action === "friend.set_alias" || found.rows[0]?.action === "friend.remove_alias") {
      // Lần lượt từng cái: cái sau đọc lại và thấy biệt danh vừa đổi, thay vì cùng ghi.
      const turn = this.aliasQueue.then(() => this.runNow(id, approvedBy, read, confirmed));
      this.aliasQueue = turn.catch(() => undefined);
      return turn;
    }
    if (!found.rows[0] || !isLabelAction(found.rows[0].action)) return this.runNow(id, approvedBy, read, confirmed);
    const turn = this.labelQueue.then(() => {
      if (this.labelWrite) throw new ActionLabelsBusyError();
      return this.runNow(id, approvedBy, read, confirmed);
    });
    this.labelQueue = turn.catch(() => undefined);
    return turn;
  }

  private async runNow(id: string, approvedBy: string, read: ZaloLookup, confirmed: Confirmed | null): Promise<ActionItem> {
    if (readSendMode(this.environment) !== "approve") {
      logger.info("zalo action refused", { id, mode: readSendMode(this.environment) });
      throw new ActionDisabledError();
    }
    const from: ActionStatus = confirmed ? "waiting_confirm" : "draft";
    const looked = await this.lookUpAgain(id, read, from);
    const { item, client, calls } = await this.inTransaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [RUN_LOCK]);
      const found = await db.query<ActionItem & { thread_type: ZaloThreadKind | null; owner_uid: string | null; params_hash: string }>(
        `SELECT a.id::text AS id, a.thread_id, a.action, a.params, a.status, t.type AS thread_type, c.zalo_uid AS owner_uid, ${PARAMS_HASH_SQL} AS params_hash
         FROM zalo_actions a LEFT JOIN threads t ON t.id = a.thread_id LEFT JOIN accounts c ON c.id = t.account_id WHERE a.id = $1 FOR UPDATE OF a`,
        [id],
      );
      const row = found.rows[0];
      if (!row || row.status !== from) throw new ActionStateError(id, "run");
      if (isHeavy(row.action) && !confirmed) throw new ActionNeedsConfirmError();
      if (confirmed && confirmed.paramsHash !== row.params_hash) throw new ActionTargetError("The action changed after the account owner was asked");
      const target = row.thread_id && row.thread_type ? { id: row.thread_id, type: row.thread_type } : null;
      const calls = await this.calls(db, row.action, row.params, target, looked);
      const client = this.client();
      if (isOutward(row.action) && isRecentIncomingRequired(this.environment) && !(target && await hasRecentIncoming(db, target.id, row.owner_uid, client?.getOwnId() ?? null))) {
        throw new ActionNoRecentIncomingError();
      }

      const counts = await db.query<{ short: number; day: number }>(
        `SELECT count(*) FILTER (WHERE approved_at > now() - make_interval(mins => $1))::int AS short,
                count(*) FILTER (WHERE approved_at > now() - interval '24 hours')::int AS day
         FROM zalo_actions WHERE approved_at IS NOT NULL`,
        [ACTION_LIMITS.shortWindowMinutes],
      );
      const { short = 0, day = 0 } = counts.rows[0] ?? {};
      // Dừng nhắn không bị trần: thao tác khác dùng hết lượt thì vẫn phải tắt được luật.
      if (short >= ACTION_LIMITS.perShortWindow && !isStop(row.action)) throw new ActionRateLimitError("10m");
      if (day >= ACTION_LIMITS.perDay && !isStop(row.action)) throw new ActionRateLimitError("24h");

      if (!client) throw new ActionUnavailableError();
      const approved = await db.query<ActionItem>(
        `UPDATE zalo_actions SET status='approved', approved_by=$2, approved_at=now() WHERE id=$1 AND status=$3 RETURNING ${RETURNING}`,
        [id, approvedBy, from],
      );
      if (!approved.rows[0]) throw new ActionStateError(id, "run");
      if (looked?.labels?.after) {
        await db.query("INSERT INTO label_backups (action_id, label_data, version) VALUES ($1, $2, $3)",
          [id, JSON.stringify(looked.labels.before.labelData), looked.labels.before.version]);
      }
      return { item: approved.rows[0], client, calls };
    });

    const results: unknown[] = [];
    const batch = looked?.checked?.batch !== undefined;
    const outcomes: CallOutcome[] = [];
    try {
      // Thu hồi một nháp có nhiều tin: từng tin một, dừng ở lỗi đầu tiên. `batch` thì chỉ dừng khi không chắc Zalo còn trả lời.
      for (const [index, call] of calls.entries()) {
        if (batch && index > 0) await new Promise((resolve) => setTimeout(resolve, this.batchPauseMs));
        let timer: NodeJS.Timeout | undefined;
        try {
          const acting = client.act(call);
          if (call.name === "updateLabels") {
            const write: Promise<unknown> = acting.then(() => undefined, () => undefined).then(() => { if (this.labelWrite === write) this.labelWrite = null; });
            this.labelWrite = write;
          }
          if (looked?.autoReply) {
            const write: Promise<unknown> = acting.then(() => undefined, () => undefined).then(() => { this.autoReplyWrites.delete(write); });
            this.autoReplyWrites.add(write);
          }
          if (looked?.checked) {
            const { writeKey } = looked.checked;
            const writes = this.heavyWrites.get(writeKey) ?? new Set<Promise<unknown>>();
            const write: Promise<unknown> = acting.then(() => undefined, () => undefined).then(() => { writes.delete(write); if (writes.size === 0) this.heavyWrites.delete(writeKey); });
            this.heavyWrites.set(writeKey, writes.add(write));
          }
          const response = await Promise.race([
            acting,
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("zalo_action_timeout")), this.timeoutMs); }),
          ]);
          results.push(response);
          outcomes.push({ kind: "answered", response });
        } catch (error) {
          if (batch) {
            const code = actionErrorCode(error);
            outcomes.push(code.startsWith("zalo_") ? { kind: "refused", code } : { kind: "unknown" });
            if (code === "timeout_unknown" || code === "network") break;
            continue;
          }
          // zca-js đọc phần trả lời SAU khi Zalo đã nhận: lỗi không có mã Zalo thì chưa chắc là bị từ chối. Đọc lại bên dưới mới biết.
          // Mã 222: người kia đã mời trước nên Zalo có thể coi lời mời này là đồng ý (ghi chú của zca-js). Không phải bị từ chối.
          const alreadyAsked = call.name === "sendFriendRequest" && actionErrorCode(error) === "zalo_222";
          if (!alreadyAsked && ((call.name !== "updateLabels" && !looked?.autoReply && !looked?.checked) || actionErrorCode(error) !== "action_failed")) throw error;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      if (looked?.labels) {
        // Zalo trả cả bộ nhãn, chứa mã của mọi cuộc chat: không lưu vào kết quả.
        results.length = 0;
        if (looked.labels.after) await this.checkLabels(looked.labels.after, read);
        results.push({ changed: looked.labels.after !== null });
      }
      if (looked?.autoReply) {
        // Zalo trả nội dung luật: chỉ lưu mã, phần còn lại đã có ở `target`.
        results.length = 0;
        const ruleId = looked.autoReply.call ? await this.checkAutoReply(looked.autoReply, read) : looked.autoReply.ruleId;
        results.push({ changed: looked.autoReply.call !== null, rule_id: ruleId });
      }
      if (looked?.checked) {
        // Zalo trả cả link và lý do từng người: chỉ lưu phần gateway tự kết luận.
        const [response] = results;
        const accepted = results.length > 0;
        results.length = 0;
        if (calls.length > 0) {
          const { error, result } = await looked.checked.check(batch ? outcomes : response, accepted);
          results.push(result);
          if (error) throw new ReadBackError(error);
        } else results.push({ changed: false });
      }
    } catch (error) {
      const code = actionErrorCode(error);
      logger.warn("zalo action failed", { id, action: item.action, code, done_calls: results.length });
      const failed = await this.database.query<ActionItem>(
        `UPDATE zalo_actions SET status='failed', error=$2, result=$3, done_at=now() WHERE id=$1 RETURNING ${RETURNING}`,
        [id, code, results.length > 0 ? partialResult(results) : null],
      );
      throw new ActionFailedError(failed.rows[0] ?? { ...item, status: "failed", error: code });
    }
    const done = await this.database.query<ActionItem>(
      `UPDATE zalo_actions SET status='done', error=NULL, result=$2, done_at=now() WHERE id=$1 RETURNING ${RETURNING}`,
      [id, storedResult(results)],
    );
    logger.info("zalo action done", { id, action: item.action });
    return done.rows[0]!;
  }

  /** Đọc lại sau khi ghi. Lệch thì chỉ báo, không ghi đè lần nữa: có thể chủ tài khoản vừa sửa nhãn trên điện thoại. */
  private async checkLabels(sent: LabelSet, read: ZaloLookup): Promise<void> {
    let now: LabelSet | null;
    try { now = parseLabels(await read({ name: "getLabels" })); } catch { throw new ReadBackError("labels_unverified"); }
    if (!now) throw new ReadBackError("labels_unverified");
    if (!sameLabels(sent, now)) throw new ReadBackError("labels_mismatch");
  }

  private async checkAutoReply(plan: AutoReplyPlan, read: ZaloLookup): Promise<number> {
    // Lần ghi trước còn treo có thể tới Zalo sau lần này và bật lại luật: chưa được báo xong. Xem trước khi đọc, không phải sau.
    const hanging = this.autoReplyWrites.size > 0;
    let list: unknown;
    try { list = await read({ name: "getAutoReplyList" }); } catch { throw new ReadBackError("auto_reply_unverified"); }
    const checked = checkAutoReply(plan, list);
    if (checked === "unreadable") throw new ReadBackError("auto_reply_unverified");
    if (!checked) throw new ReadBackError("auto_reply_mismatch");
    if (hanging) throw new ReadBackError("auto_reply_unverified");
    return checked.ruleId;
  }

  /** Tên người nhận: gateway tự tra, để chủ tài khoản biết đang nhắn ai. */
  readonly namesOf: NamesOf = async (uids) => {
    if (uids.length === 0) return new Map();
    const found = await this.database.query<{ id: string; name: string | null }>(
      `SELECT u.id, coalesce(p.contact_name, t.name, p.display_name, p.zalo_name) AS name FROM unnest($1::text[]) AS u(id)
       LEFT JOIN threads t ON t.id = u.id AND t.type = 'user' LEFT JOIN people p ON p.uid = u.id`, [uids]);
    return new Map(found.rows.map((row) => [row.id, row.name]));
  };

  /** Người gateway đã biết, kèm tên. `chatNames`: dùng cả tên chat riêng và tên chủ tài khoản lưu, chỉ cho key thấy tất cả. Người lạ không có trong kết quả. */
  readonly peopleOf = (chatNames: boolean): PeopleOf => async (uids) => {
    const found = await this.database.query<{ id: string; name: string | null }>(
      `SELECT p.uid AS id, coalesce(CASE WHEN $2::boolean THEN coalesce(p.contact_name, t.name) END, p.display_name, p.zalo_name) AS name FROM people p LEFT JOIN threads t ON t.id = p.uid AND t.type = 'user' WHERE p.uid = ANY($1::text[])`, [uids, chatNames]);
    return new Map(found.rows.map((row) => [row.id, row.name]));
  };

  /** Tin để xoá cuộc chat tới đó: tin cuối có đủ mã, hoặc đúng tin đã được đồng ý. */
  readonly messageOf: MessageOf = async (threadId, msgId) => {
    const found = await this.database.query<LastMessage>(
      `SELECT msg_id, cli_msg_id, sender_uid, ts FROM messages WHERE thread_id = $1 AND ($2::text IS NULL OR msg_id = $2) AND cli_msg_id IS NOT NULL AND sender_uid IS NOT NULL
       ORDER BY ts DESC, id DESC LIMIT 1`, [threadId, msgId]);
    return found.rows[0] ?? null;
  };

  /** Tin thẻ quay về qua listener. Tin không có số tài khoản nên nhận theo loại thẻ và người gửi, không biết được là thẻ của tài khoản nào. */
  readonly ownCards: OwnCards = async (threadId, since) => (await this.database.query<{ msg_id: string }>(
    "SELECT msg_id FROM messages WHERE thread_id = $1 AND ts >= $2 AND sender_uid = $3 AND raw->'content'->>'action' = 'zinstant.bankcard'", [threadId, since, this.client()?.getOwnId() ?? null])).rows.map((row) => row.msg_id);

  /** Phần giống nhau của mọi lần dựng kế hoạch. */
  planDeps() { return { messageOf: this.messageOf, messagesOf: this.messagesOf, ownCards: this.ownCards, accounts: bankAccounts(this.environment) }; }

  private async imageOf(id: string, action: ActionName) {
    if (!isImageAction(action)) return null;
    const image = await loadImage(this.database, id);
    if (!image) throw new ActionImageMissingError();
    return image;
  }

  /** Ảnh của thao tác đã ngã ngũ hay nháp bỏ quên. */
  clearImages(): Promise<void> { return clearImages(this.database); }

  readonly messagesOf: MessagesOf = async (threadId, msgIds) => (await this.database.query<StoredMessage>(
    "SELECT msg_id, cli_msg_id, sender_uid, sender_name, ts, msg_type AS type, text, recalled_at FROM messages WHERE thread_id = $1 AND msg_id = ANY($2::text[])", [threadId, msgIds])).rows;

  /** Dựng lệnh Zalo từ tham số đã kiểm; thứ nó trỏ tới đọc lại trong khoá. Hình dạng sai (sửa ngoài API) thì không chạy. */
  private async calls(db: PoolClient, action: ActionName, p: Record<string, unknown>, target: Target | null, looked: LookupResult | null): Promise<ZaloActionCall[]> {
    const thread = (): Target => {
      if (!target) throw new ActionTargetError("This action needs a chat");
      return target;
    };
    const group = (): string => {
      const chat = thread();
      if (chat.type !== "group") throw new ActionTargetError("This action is only for groups");
      return chat.id;
    };
    const str = (name: string): string => {
      const value = p[name];
      if (typeof value !== "string" || value === "") throw new ActionTargetError(`The stored ${name} is not valid`);
      return value;
    };
    const bool = (name: string): boolean => p[name] === true;
    const message = async (msgId: string): Promise<MessageRow> => {
      const found = await db.query<MessageRow>(
        "SELECT msg_id, cli_msg_id, sender_uid, msg_type AS type, attachment, recalled_at FROM messages WHERE msg_id = $1 AND thread_id = $2",
        [msgId, thread().id],
      );
      const row = found.rows[0];
      if (!row || row.recalled_at) throw new ActionTargetError("The message is gone or was recalled");
      return row;
    };
    const pollId = async (): Promise<number> => {
      group();
      const poll = resolvePoll(await message(str("poll_msg_id")));
      if (!poll) throw new ActionTargetError("The message is not a poll");
      return Number(poll.poll_id);
    };
    const reminder = () => {
      const repeat = REMINDER_REPEAT[str("repeat") as keyof typeof REMINDER_REPEAT];
      const startTime = ms(p.start_at);
      if (repeat === undefined || !Number.isFinite(startTime)) throw new ActionTargetError("The stored reminder is not valid");
      return { threadId: thread().id, kind: thread().type, title: str("title"), startTime, repeat, ...(typeof p.emoji === "string" ? { emoji: p.emoji } : {}) };
    };
    const strings = (name: string): string[] => {
      const value = p[name];
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new ActionTargetError(`The stored ${name} is not valid`);
      return value as string[];
    };
    const int = (name: string): number => {
      const value = p[name];
      if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new ActionTargetError(`The stored ${name} is not valid`);
      return value;
    };
    const chat = () => ({ threadId: thread().id, kind: thread().type });

    if (isCheckedAction(action)) {
      if (!looked?.checked) throw new ActionTargetError("The target was not read");
      return callsOf(looked.checked);
    }
    switch (action) {
      case "poll.create": {
        const expires = p.expires_at === undefined ? undefined : ms(p.expires_at);
        if (expires !== undefined && !(expires > Date.now())) throw new ActionTargetError("The poll deadline has passed");
        return [{ name: "createPoll", groupId: group(), question: str("question"), options: strings("options"),
          ...(expires !== undefined ? { expiredTime: expires } : {}),
          allowMultiChoices: bool("multiple"), allowAddNewOption: bool("allow_add_option"), hideVotePreview: bool("hide_results_until_vote"), isAnonymous: bool("anonymous") }];
      }
      case "poll.vote": {
        const ids = p.option_ids;
        if (!Array.isArray(ids) || ids.some((item) => typeof item !== "number" || !Number.isSafeInteger(item))) throw new ActionTargetError("The stored option_ids is not valid");
        return [{ name: "votePoll", pollId: await pollId(), optionIds: ids as number[] }];
      }
      case "poll.lock": return [{ name: "lockPoll", pollId: await pollId() }];
      case "poll.add_options": return [{ name: "addPollOptions", pollId: await pollId(), options: strings("options"), votedOptionIds: looked?.votedOptionIds ?? [] }];
      case "poll.share": return [{ name: "sharePoll", pollId: await pollId() }];
      case "reminder.create": return [{ name: "createReminder", ...reminder() }];
      case "reminder.edit": return [{ name: "editReminder", topicId: str("reminder_id"), ...reminder() }];
      case "reminder.remove": return [{ name: "removeReminder", ...chat(), reminderId: str("reminder_id") }];
      case "note.create": return [{ name: "createNote", groupId: group(), title: str("text"), pinAct: bool("pin") }];
      case "note.edit": return [{ name: "editNote", groupId: group(), topicId: str("note_id"), title: str("text"), pinAct: bool("pin") }];
      case "reaction.add": {
        const icon = REACTION_ICONS[str("icon") as keyof typeof REACTION_ICONS];
        if (icon === undefined) throw new ActionTargetError("The stored icon is not valid");
        const row = await message(str("msg_id"));
        if (!row.cli_msg_id) throw new ActionTargetError("This message cannot take a reaction");
        return [{ name: "addReaction", ...chat(), icon, msgId: row.msg_id, cliMsgId: row.cli_msg_id }];
      }
      case "message.undo": {
        // Chỉ tin do gateway gửi: nháp outbox đã `sent` trong chính cuộc chat này, mã tin Zalo đã lưu.
        const sent = await db.query<{ zalo_msg_ids: string[] }>(
          "SELECT zalo_msg_ids FROM outbox WHERE id = $1::bigint AND thread_id = $2 AND status = 'sent'", [str("outbox_id"), thread().id]);
        const ids = sent.rows[0]?.zalo_msg_ids ?? [];
        if (ids.length === 0) throw new ActionTargetError("Only a sent draft of this chat with known Zalo message ids can be recalled");
        // cliMsgId chỉ có khi listener đã thấy chính tin đó quay về.
        const seen = await db.query<{ msg_id: string; cli_msg_id: string | null; recalled_at: Date | null }>(
          "SELECT msg_id, cli_msg_id, recalled_at FROM messages WHERE msg_id = ANY($1::text[]) AND thread_id = $2", [ids, thread().id]);
        const byId = new Map(seen.rows.map((row) => [row.msg_id, row]));
        const pending = ids.filter((msgId) => !byId.get(msgId)?.recalled_at);
        if (pending.length === 0) throw new ActionTargetError("These messages are already recalled");
        if (pending.some((msgId) => !byId.get(msgId)?.cli_msg_id)) throw new ActionTargetError("The gateway has not seen these messages come back yet; try again in a moment");
        return pending.map((msgId) => ({ name: "undo" as const, ...chat(), msgId, cliMsgId: byId.get(msgId)!.cli_msg_id! }));
      }
      case "conversation.pin": return [{ name: "setPinnedConversations", ...chat(), pinned: true }];
      case "conversation.unpin": return [{ name: "setPinnedConversations", ...chat(), pinned: false }];
      case "conversation.mute": {
        const duration = MUTE_DURATIONS[str("duration") as keyof typeof MUTE_DURATIONS];
        if (duration === undefined) throw new ActionTargetError("The stored duration is not valid");
        return [{ name: "setMute", ...chat(), mute: true, duration }];
      }
      case "conversation.unmute": return [{ name: "setMute", ...chat(), mute: false, duration: -1 }];
      case "conversation.archive": return [{ name: "updateArchivedChatList", ...chat(), archived: true }];
      case "conversation.unarchive": return [{ name: "updateArchivedChatList", ...chat(), archived: false }];
      case "conversation.mark_unread": return [{ name: "addUnreadMark", ...chat() }];
      case "conversation.mark_read": return [{ name: "removeUnreadMark", ...chat() }];
      case "label.add":
      case "label.remove": {
        group();
        if (!looked?.labels) throw new ActionTargetError("The labels were not read");
        if (looked.labels.otherLabel && !bool("replace")) throw new ActionOtherLabelError();
        const after = looked.labels.after;
        return after ? [{ name: "updateLabels", labelData: after.labelData, version: after.version }] : [];
      }
      case "quick_message.add": return [{ name: "addQuickMessage", keyword: str("keyword"), title: str("text") }];
      case "quick_message.update": return [{ name: "updateQuickMessage", itemId: int("item_id"), keyword: str("keyword"), title: str("text") }];
      case "quick_message.remove": return [{ name: "removeQuickMessage", itemId: int("item_id") }];
      case "auto_reply.create":
      case "auto_reply.update":
      case "auto_reply.disable":
      case "auto_reply.delete": {
        if (!looked?.autoReply) throw new ActionTargetError("The auto-replies were not read");
        return looked.autoReply.call ? [looked.autoReply.call] : [];
      }
      case "confirm.test": return [];
    }
  }

  private async inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.database.connect();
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
}
