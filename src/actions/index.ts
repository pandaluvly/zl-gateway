// Hàng chờ thao tác thường (spec 2026-12-22 Phần B, B3). Chỉ src/api/actions.ts được nạp module này (test/read-only-source.test.ts).
// Mỗi thao tác chạy đúng một lần, sau khi người bấm chạy; không tự thử lại.
import type { Pool, PoolClient } from "pg";
import { readSendMode } from "../config.js";
import { errorCode, isNetworkError } from "../errors.js";
import { logger } from "../logger.js";
import { resolvePoll } from "../api/messageFile.js";
import type { ZaloActionCall, ZaloClient, ZaloThreadKind } from "../zalo/client.js";
import { MUTE_DURATIONS, REACTION_ICONS, REMINDER_REPEAT, type ActionName } from "./catalog.js";

export type ActionStatus = "draft" | "approved" | "done" | "failed" | "rejected";
export type ActionItem = {
  id: string; thread_id: string | null; action: ActionName; params: Record<string, unknown>; status: ActionStatus;
  created_by: string | null; approved_by: string | null; approved_at: Date | null; done_at: Date | null;
  result: unknown; error: string | null; created_at: Date;
};

/** Trần riêng với trần gửi tin (spec B3): 30 thao tác mỗi 10 phút, 200 mỗi ngày. Mỗi lần Zalo tối đa 20 giây. */
export const ACTION_LIMITS = Object.freeze({ perShortWindow: 30, shortWindowMinutes: 10, perDay: 200, timeoutMs: 20_000 });
/** Kết quả Zalo trả lưu tối đa chừng này byte JSON; dài hơn thì chỉ ghi là đã cắt. */
const MAX_RESULT_BYTES = 32 * 1024;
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
}

/** Mã lỗi ngắn cho cột `error`: không chép message của Zalo. */
function actionErrorCode(error: unknown): string {
  if (error instanceof Error && error.message === "zalo_action_timeout") return "timeout_unknown";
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

const ms = (value: unknown): number => Date.parse(String(value));

type Target = Readonly<{ id: string; type: ZaloThreadKind }>;
type MessageRow = { msg_id: string; cli_msg_id: string | null; sender_uid: string | null; type: string | null; attachment: unknown; recalled_at: Date | null };

export class ActionService {
  constructor(private readonly database: Pool, private readonly client: () => ZaloClient | null, private readonly environment: NodeJS.ProcessEnv = process.env) {}

  async create(threadId: string | null, action: ActionName, params: Record<string, unknown>, createdBy: string): Promise<ActionItem> {
    const result = await this.database.query<ActionItem>(
      `INSERT INTO zalo_actions (thread_id, action, params, created_by) VALUES ($1, $2, $3, $4) RETURNING ${RETURNING}`,
      [threadId, action, JSON.stringify(params), createdBy],
    );
    return result.rows[0]!;
  }

  async reject(id: string): Promise<ActionItem> {
    const result = await this.database.query<ActionItem>(`UPDATE zalo_actions SET status='rejected' WHERE id=$1 AND status='draft' RETURNING ${RETURNING}`, [id]);
    if (!result.rows[0]) throw new ActionStateError(id, "reject");
    return result.rows[0];
  }

  /**
   * Chạy một thao tác, đúng một lần. Thứ tự: SEND_MODE → khoá → còn `draft` → đọc lại thứ nó trỏ tới (trong khoá)
   * → trần 30/10 phút và 200/ngày → có phiên Zalo → `approved` → gọi Zalo → `done` hoặc `failed`.
   */
  async run(id: string, approvedBy: string): Promise<ActionItem> {
    if (readSendMode(this.environment) !== "approve") {
      logger.info("zalo action refused", { id, mode: readSendMode(this.environment) });
      throw new ActionDisabledError();
    }
    const { item, client, calls } = await this.inTransaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [RUN_LOCK]);
      const found = await db.query<ActionItem & { thread_type: ZaloThreadKind | null }>(
        `SELECT a.id::text AS id, a.thread_id, a.action, a.params, a.status, t.type AS thread_type
         FROM zalo_actions a LEFT JOIN threads t ON t.id = a.thread_id WHERE a.id = $1 FOR UPDATE OF a`,
        [id],
      );
      const row = found.rows[0];
      if (!row || row.status !== "draft") throw new ActionStateError(id, "run");
      const target = row.thread_id && row.thread_type ? { id: row.thread_id, type: row.thread_type } : null;
      const calls = await this.calls(db, row.action, row.params, target);

      const counts = await db.query<{ short: number; day: number }>(
        `SELECT count(*) FILTER (WHERE approved_at > now() - make_interval(mins => $1))::int AS short,
                count(*) FILTER (WHERE approved_at > now() - interval '24 hours')::int AS day
         FROM zalo_actions WHERE approved_at IS NOT NULL`,
        [ACTION_LIMITS.shortWindowMinutes],
      );
      const { short = 0, day = 0 } = counts.rows[0] ?? {};
      if (short >= ACTION_LIMITS.perShortWindow) throw new ActionRateLimitError("10m");
      if (day >= ACTION_LIMITS.perDay) throw new ActionRateLimitError("24h");

      const client = this.client();
      if (!client) throw new ActionUnavailableError();
      const approved = await db.query<ActionItem>(
        `UPDATE zalo_actions SET status='approved', approved_by=$2, approved_at=now() WHERE id=$1 AND status='draft' RETURNING ${RETURNING}`,
        [id, approvedBy],
      );
      if (!approved.rows[0]) throw new ActionStateError(id, "run");
      return { item: approved.rows[0], client, calls };
    });

    const results: unknown[] = [];
    try {
      // Thu hồi một nháp có nhiều tin: từng tin một, dừng ở lỗi đầu tiên.
      for (const call of calls) {
        let timer: NodeJS.Timeout | undefined;
        try {
          results.push(await Promise.race([
            client.act(call),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("zalo_action_timeout")), ACTION_LIMITS.timeoutMs); }),
          ]));
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    } catch (error) {
      const code = actionErrorCode(error);
      logger.warn("zalo action failed", { id, action: item.action, code, done_calls: results.length });
      const failed = await this.database.query<ActionItem>(
        `UPDATE zalo_actions SET status='failed', error=$2, result=$3, done_at=now() WHERE id=$1 RETURNING ${RETURNING}`,
        [id, code, results.length > 0 ? storedResult(results) : null],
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

  /** Dựng lệnh Zalo từ tham số đã kiểm; thứ nó trỏ tới đọc lại trong khoá. Hình dạng sai (sửa ngoài API) thì không chạy. */
  private async calls(db: PoolClient, action: ActionName, p: Record<string, unknown>, target: Target | null): Promise<ZaloActionCall[]> {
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
      case "poll.add_options": return [{ name: "addPollOptions", pollId: await pollId(), options: strings("options") }];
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
      case "message.delete_for_me": {
        const row = await message(str("msg_id"));
        if (!row.cli_msg_id || !row.sender_uid) throw new ActionTargetError("This message cannot be deleted");
        return [{ name: "deleteMessageForMe", ...chat(), msgId: row.msg_id, cliMsgId: row.cli_msg_id, uidFrom: row.sender_uid }];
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
      case "quick_message.add": return [{ name: "addQuickMessage", keyword: str("keyword"), title: str("text") }];
      case "quick_message.update": return [{ name: "updateQuickMessage", itemId: int("item_id"), keyword: str("keyword"), title: str("text") }];
      case "quick_message.remove": return [{ name: "removeQuickMessage", itemId: int("item_id") }];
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
