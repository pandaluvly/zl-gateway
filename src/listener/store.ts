/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Pool } from "pg";
import { applyMembershipRules } from "../admin.js";
import { errorCode, isNetworkError } from "../errors.js";
import { logger } from "../logger.js";
import type { Notifier } from "../notify/index.js";
import type { ZaloThreadKind } from "../zalo/client.js";
import type { ZaloRateLimit } from "../zalo/rateLimit.js";
import { GroupEventType, type GroupEvent, type Message, type Reaction, type Undo } from "../zalo/zcaTypes.js";
import { writeGroupInfo } from "./groupWrite.js";
import { writeProfile } from "./profiles.js";

const asRecord = (value: unknown): Record<string, any> => value !== null && typeof value === "object" ? value as Record<string, any> : {};
const at = (value: unknown) => new Date(typeof value === "number" || typeof value === "string" ? Number(value) : Date.now());

export function mapMessage(message: Message) {
  const data = asRecord(message.data);
  const content = data.content;
  const object = asRecord(content);
  const isGroup = message.type === 1;
  return {
    msgId: String(data.msgId ?? data.msg_id ?? data.id ?? ""),
    cliMsgId: data.cliMsgId ?? data.cli_msg_id ?? null,
    threadId: String(message.threadId ?? data.threadId ?? data.uidTo ?? ""),
    senderUid: data.uidFrom ? String(data.uidFrom) : null,
    senderName: data.dName ?? data.senderName ?? null,
    ts: at(data.ts),
    msgType: data.msgType == null ? null : String(data.msgType),
    text: typeof content === "string" ? content : [object.title, object.description].filter(Boolean).join(" · ") || null,
    attachment: typeof content === "object" && content !== null ? content : null,
    raw: data,
    type: (isGroup ? "group" : "user") as "group" | "user",
  };
}

const LEAVE_EVENTS = new Set<string>([GroupEventType.LEAVE, GroupEventType.REMOVE_MEMBER, GroupEventType.BLOCK_MEMBER]);
// Chỉ các loại này đổi thành viên, quyền hoặc tên; loại khác chỉ ghi vào events.
const DIRECTORY_EVENTS = new Set<string>([...LEAVE_EVENTS, GroupEventType.JOIN, GroupEventType.ADD_ADMIN, GroupEventType.REMOVE_ADMIN, GroupEventType.UPDATE]);

const INFO_DELAY_MS = 60_000;
const INFO_MAX_RETRIES = 3;
const HOUR_MS = 3_600_000;

type ThreadKind = "group" | "user";
type PendingInfo = { type: ThreadKind; retries: number; dueAt: number };
type InfoBatch = Array<[string, PendingInfo]>;

export class MessageStore {
  private pendingInfo = new Map<string, PendingInfo>();
  private abandonedInfo = new Map<string, number>();
  private infoTimer?: NodeJS.Timeout;
  private infoTimerAt = 0;
  private infoWork: Promise<void> = Promise.resolve();
  private lastInfoAlert = Number.NEGATIVE_INFINITY;
  constructor(private readonly pool: Pool, private readonly accountId: number, private readonly rateLimit: ZaloRateLimit, private readonly notifier?: Notifier, private readonly onMessageSaved?: (msgId: string) => void) {}
  /**
   * Ghi mốc lấy bù: sớm nhất trong mốc còn dang dở, tin cuối đã lưu và lúc rớt kết nối. Null khi chưa có tin nào (máy mới cài).
   * Bỏ qua cuộc chat mang giờ tương lai, kẻo một tin sai giờ che mất khoảng lỡ.
   */
  async markMissed(lostAt: Date | null): Promise<Date | null> {
    const result = await this.pool.query<{ missed_since: Date | null }>(
      `UPDATE accounts a SET missed_since = least(a.missed_since, t.last, CASE WHEN t.last IS NOT NULL THEN $2::timestamptz END)
       FROM (SELECT max(last_message_at) FILTER (WHERE last_message_at <= now()) AS last FROM threads WHERE account_id=$1) t
       WHERE a.id=$1 RETURNING a.missed_since`, [this.accountId, lostAt]);
    return result.rows[0]?.missed_since ?? null;
  }
  async clearMissed(): Promise<void> {
    await this.pool.query("UPDATE accounts SET missed_since=NULL WHERE id=$1", [this.accountId]);
  }
  /**
   * Tin để hỏi Zalo "sau tin này có gì": tin cuối của loại chat này tính tới `cutoff`. Nếu sau nó chưa có tin nào đã lưu
   * (tới `since`) thì lùi thêm một tin, để câu trả lời luôn phải có ít nhất một tin đã biết. `nextAt`: giờ của tin đã biết đó.
   */
  async lastKnown(kind: ZaloThreadKind, since: Date, cutoff: Date): Promise<{ msgId: string; at: Date; nextAt: Date | null } | null> {
    const from = "FROM messages m JOIN threads t ON t.id=m.thread_id WHERE t.account_id=$1 AND t.type=$2";
    const [last, previous] = (await this.pool.query<{ msg_id: string; ts: Date }>(
      `SELECT m.msg_id, m.ts ${from} AND m.ts <= $3 ORDER BY m.ts DESC, m.id DESC LIMIT 2`, [this.accountId, kind, cutoff])).rows;
    if (last === undefined) {
      // Mọi tin loại này đều nằm giữa cutoff và since: hỏi từ tin sớm nhất.
      const first = (await this.pool.query<{ msg_id: string; ts: Date }>(
        `SELECT m.msg_id, m.ts ${from} AND m.ts <= $3 ORDER BY m.ts, m.id LIMIT 1`, [this.accountId, kind, since])).rows[0];
      return first === undefined ? null : { msgId: first.msg_id, at: first.ts, nextAt: null };
    }
    const next = (await this.pool.query<{ ts: Date | null }>(
      `SELECT min(m.ts) AS ts ${from} AND m.ts > $3 AND m.ts <= $4`, [this.accountId, kind, last.ts, since])).rows[0]?.ts ?? null;
    if (next !== null || previous === undefined) return { msgId: last.msg_id, at: last.ts, nextAt: next };
    return { msgId: previous.msg_id, at: previous.ts, nextAt: last.ts };
  }
  /** Các msg_id chưa có trong database. */
  async unknownMessages(ids: readonly string[]): Promise<Set<string>> {
    const known = await this.pool.query<{ msg_id: string }>("SELECT msg_id FROM messages WHERE msg_id = ANY($1::text[])", [ids]);
    const found = new Set(known.rows.map((row) => row.msg_id));
    return new Set(ids.filter((id) => !found.has(id)));
  }
  /** Tin này đã lưu mà chưa đánh dấu thu hồi. */
  async awaitsUndo(msgId: string): Promise<boolean> {
    return (await this.pool.query("SELECT 1 FROM messages WHERE msg_id=$1 AND recalled_at IS NULL", [msgId])).rows.length > 0;
  }
  async saveMessage(message: Message): Promise<void> {
    const item = mapMessage(message);
    if (!item.msgId || !item.threadId) return;
    if (item.senderUid) await this.pool.query("INSERT INTO people (uid, display_name, first_seen_at, last_seen_at) VALUES ($1,$2,now(),now()) ON CONFLICT (uid) DO UPDATE SET display_name=coalesce(EXCLUDED.display_name,people.display_name), last_seen_at=now()", [item.senderUid, item.senderName]);
    const thread = await this.pool.query("INSERT INTO threads (id,account_id,type,last_message_at) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET last_message_at=greatest(threads.last_message_at,EXCLUDED.last_message_at) RETURNING (xmax=0) AS inserted", [item.threadId, this.accountId, item.type, item.ts]);
    const saved = await this.pool.query("INSERT INTO messages (msg_id,cli_msg_id,thread_id,sender_uid,sender_name,ts,msg_type,text,attachment,raw) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (msg_id) DO NOTHING RETURNING msg_id", [item.msgId, item.cliMsgId, item.threadId, item.senderUid, item.senderName, item.ts, item.msgType, item.text, item.attachment, item.raw]);
    if (thread.rows[0]?.inserted) {
      this.queueInfo(item.threadId, item.type);
      if (item.type === "user") await this.applyMembershipRules(item.threadId);
    }
    // Lệnh thu hồi có thể được lưu trước tin (tin nằm trong đệm lúc database hỏng). Chạy cả khi tin trùng, phòng lần trước hỏng giữa chừng.
    await this.pool.query(
      `UPDATE messages SET recalled_at=now() WHERE msg_id=$1 AND recalled_at IS NULL AND EXISTS (
         SELECT 1 FROM events WHERE thread_id=$2 AND type='undo' AND payload->'content'->>'globalMsgId'=$1)`, [item.msgId, item.threadId]);
    // Tin trùng (Zalo gửi lại) không chèn thêm dòng nên không báo lần nữa.
    if (saved.rows.length > 0) this.onMessageSaved?.(item.msgId);
  }
  // Lỗi ở đây không được làm rớt tin: tin đã lưu, định kỳ 15 phút sẽ áp lại.
  private async applyMembershipRules(threadId: string): Promise<void> {
    try {
      const added = await applyMembershipRules(this.pool, threadId);
      if (added > 0) logger.info("membership tags applied", { stage: "new_user_thread", added });
    } catch (error) {
      logger.warn("could not apply membership tag rules", { stage: "new_user_thread", code: errorCode(error) ?? (error instanceof Error ? error.name : null) });
    }
  }
  async saveUndo(undo: Undo): Promise<void> {
    const data = asRecord(undo.data);
    const content = asRecord(data.content);
    const msgId = String(content.globalMsgId ?? "");
    if (msgId) {
      // Chữ máy nghe được là do gateway tạo thêm: người gửi thu hồi thì không giữ nữa. Xoá trước: hỏng giữa chừng thì lượt
      // lấy bù sau vẫn thấy tin chưa đánh dấu và làm lại.
      await this.pool.query("DELETE FROM message_transcripts WHERE msg_id=$1", [msgId]);
      await this.pool.query("UPDATE messages SET recalled_at=now() WHERE msg_id=$1", [msgId]);
    }
    if (undo.threadId) {
      await this.pool.query(
        "INSERT INTO threads (id,account_id,type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [undo.threadId, this.accountId, undo.isGroup ? "group" : "user"],
      );
    }
    await this.pool.query(
      "INSERT INTO events (thread_id,type,actor_uid,payload,ts) VALUES ($1,'undo',$2,$3,$4)",
      [undo.threadId || null, data.uidFrom ?? null, data, at(data.ts)],
    );
    // Tin được lưu đúng lúc đang ghi lệnh này: lần đánh dấu ở trên chưa thấy tin, `saveMessage` chưa thấy lệnh.
    if (msgId) await this.pool.query("UPDATE messages SET recalled_at=now() WHERE msg_id=$1 AND recalled_at IS NULL", [msgId]);
  }
  /**
   * Cảm xúc thả vào tin: mỗi người một cảm xúc mỗi tin (thả mới thì thay), icon rỗng là bỏ cảm xúc.
   * Một sự kiện có thể nhắm nhiều tin (`rMsg`). Không lưu gì khác của sự kiện.
   */
  async saveReaction(reaction: Reaction): Promise<void> {
    const data = asRecord(reaction.data);
    const content = asRecord(data.content);
    const reactor = data.uidFrom == null ? "" : String(data.uidFrom);
    const threadId = String(reaction.threadId ?? "");
    if (!reactor || !threadId) return;
    const icon = typeof content.rIcon === "string" ? content.rIcon.replaceAll("\0", "").slice(0, 50) : "";
    const ts = at(data.ts);
    if (Number.isNaN(ts.getTime()) || reactor.includes("\0") || threadId.includes("\0")) return;
    // Tối đa 50 tin mỗi sự kiện; bỏ id rỗng, "0" hay có ký tự NUL.
    const targets = (Array.isArray(content.rMsg) ? content.rMsg : [])
      .map((item) => asRecord(item).gMsgID)
      .filter((id): id is string | number => id != null && /^[^\0]{1,200}$/.test(String(id)) && String(id) !== "0")
      .map(String)
      .slice(0, 50);
    for (const msgId of targets) {
      if (icon === "") {
        // Bỏ cảm xúc đến muộn không xoá cảm xúc mới hơn.
        await this.pool.query("DELETE FROM message_reactions WHERE msg_id=$1 AND reactor_uid=$2 AND ts <= $3", [msgId, reactor, ts]);
      } else {
        await this.pool.query(
          `INSERT INTO message_reactions (msg_id,thread_id,reactor_uid,icon,ts) VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (msg_id, reactor_uid) DO UPDATE SET icon=EXCLUDED.icon, ts=EXCLUDED.ts WHERE message_reactions.ts <= EXCLUDED.ts`,
          [msgId, threadId, reactor, icon, ts],
        );
      }
    }
  }
  async saveGroupEvent(event: GroupEvent): Promise<void> {
    const data = asRecord(event.data);
    const threadId = String(event.threadId ?? data.groupId ?? "");
    let newThread = false;
    if (threadId) {
      const thread = await this.pool.query(
        "INSERT INTO threads (id,account_id,type) VALUES ($1,$2,'group') ON CONFLICT DO NOTHING RETURNING id",
        [threadId, this.accountId],
      );
      newThread = thread.rows.length > 0;
    }
    const targets = (Array.isArray(data.updateMembers) ? data.updateMembers : [])
      .map((member) => typeof member === "string" ? member : asRecord(member).id)
      .filter((uid): uid is string | number => uid != null)
      .map(String);
    const eventType = String(event.type ?? "group_event");
    await this.pool.query(
      "INSERT INTO events (thread_id,type,actor_uid,target_uids,payload,ts) VALUES ($1,$2,$3,$4,$5,$6)",
      [threadId || null, eventType, data.sourceId ?? data.actorId ?? data.uidFrom ?? null, targets, data, at(data.time ?? data.ts)],
    );
    if (!threadId) return;
    await this.applyMemberEvent(eventType, threadId, targets);
    if (eventType === GroupEventType.UPDATE && data.groupName) {
      await this.pool.query("UPDATE threads SET name=$2, updated_at=now() WHERE id=$1", [threadId, String(data.groupName)]);
      await this.pool.query("INSERT INTO thread_tags (thread_id,tag,source) SELECT $1,tag,'rule' FROM tag_rules WHERE active AND $2 ~* name_regex ON CONFLICT DO NOTHING", [threadId, String(data.groupName)]);
    }
    // Thread mới tạo ở đây thì saveMessage sẽ không thấy nó là mới, nên phải xin thông tin luôn.
    if (newThread || DIRECTORY_EVENTS.has(eventType)) this.queueInfo(threadId, "group");
  }

  private async applyMemberEvent(eventType: string, threadId: string, targets: string[]): Promise<void> {
    for (const uid of targets) {
      if (LEAVE_EVENTS.has(eventType)) {
        await this.pool.query("UPDATE members SET left_at=now() WHERE thread_id=$1 AND uid=$2", [threadId, uid]);
      } else if (eventType === GroupEventType.REMOVE_ADMIN) {
        await this.pool.query("UPDATE members SET role='member' WHERE thread_id=$1 AND uid=$2", [threadId, uid]);
      } else if (eventType === GroupEventType.JOIN || eventType === GroupEventType.ADD_ADMIN) {
        await this.pool.query("INSERT INTO people (uid,first_seen_at,last_seen_at) VALUES ($1,now(),now()) ON CONFLICT (uid) DO UPDATE SET last_seen_at=now()", [uid]);
        if (eventType === GroupEventType.JOIN) {
          await this.pool.query("INSERT INTO members (thread_id,uid,role,joined_at,left_at) VALUES ($1,$2,'member',now(),null) ON CONFLICT (thread_id,uid) DO UPDATE SET left_at=null", [threadId, uid]);
        } else {
          await this.pool.query("INSERT INTO members (thread_id,uid,role,left_at) VALUES ($1,$2,'admin',null) ON CONFLICT (thread_id,uid) DO UPDATE SET role='admin',left_at=null", [threadId, uid]);
        }
      }
    }
  }

  queueInfo(threadId: string, type: ThreadKind = "group"): void {
    const abandonedAt = this.abandonedInfo.get(threadId);
    if (abandonedAt !== undefined && Date.now() - abandonedAt < HOUR_MS) return;
    this.abandonedInfo.delete(threadId);
    // Đang chờ rồi thì giữ nguyên số lần đã thử và hạn cũ.
    if (!this.pendingInfo.has(threadId)) this.pendingInfo.set(threadId, { type, retries: 0, dueAt: Date.now() + INFO_DELAY_MS });
    this.scheduleInfoFlush();
  }

  private scheduleInfoFlush(): void {
    if (this.pendingInfo.size === 0) return;
    const next = Math.min(...[...this.pendingInfo.values()].map((item) => item.dueAt));
    if (this.infoTimer) {
      if (this.infoTimerAt <= next) return;
      clearTimeout(this.infoTimer);
    }
    this.infoTimerAt = next;
    this.infoTimer = setTimeout(() => {
      this.infoTimer = undefined;
      void this.flushInfo().catch((error: unknown) => logger.error("thread info flush crashed", { code: errorCode(error) ?? null }));
    }, Math.max(0, next - Date.now()));
  }

  /** Lấy thông tin cho các thread đã đến hạn (`all`: không chờ hạn). Chạy lần lượt, không chồng nhau. */
  flushInfo(all = false): Promise<void> {
    const run = async (): Promise<void> => {
      const due: InfoBatch = [...this.pendingInfo.entries()].filter(([, item]) => all || item.dueAt <= Date.now());
      for (const [id] of due) this.pendingInfo.delete(id);
      await this.flushGroups(due.filter(([, item]) => item.type === "group"));
      await this.flushUsers(due.filter(([, item]) => item.type === "user"));
      this.scheduleInfoFlush();
    };
    this.infoWork = this.infoWork.then(run, run);
    return this.infoWork;
  }

  private async flushGroups(batch: InfoBatch): Promise<void> {
    if (batch.length === 0) return;
    let groups: Awaited<ReturnType<ZaloRateLimit["getGroupInfo"]>>;
    try {
      groups = await this.rateLimit.getGroupInfo(batch.map(([id]) => id));
    } catch (error) {
      for (const [id, item] of batch) await this.infoFailed(id, item, error);
      return;
    }
    for (const [id, item] of batch) {
      const group = groups[id];
      if (!group) continue;
      try {
        await writeGroupInfo(this.pool, null, id, group);
      } catch (error) {
        await this.infoFailed(id, item, error);
      }
    }
  }

  private async flushUsers(batch: InfoBatch): Promise<void> {
    if (batch.length === 0) return;
    let people: Awaited<ReturnType<ZaloRateLimit["getUserInfo"]>>;
    try {
      people = await this.rateLimit.getUserInfo(batch.map(([id]) => id));
    } catch (error) {
      for (const [id, item] of batch) await this.infoFailed(id, item, error);
      return;
    }
    const byId = new Map(Object.entries(people).map(([id, profile]) => [id.replace(/_0$/, ""), profile]));
    for (const [id, item] of batch) {
      const profile = byId.get(id);
      if (!profile) continue;
      try {
        await this.pool.query("UPDATE threads SET name=nullif($2,''), info_synced_at=now(), updated_at=now() WHERE id=$1", [id, String(profile.displayName ?? profile.zaloName ?? "")]);
        await writeProfile(this.pool, id, profile);
      } catch (error) {
        await this.infoFailed(id, item, error);
      }
    }
  }

  // Chỉ log code/name, không log message.
  private async infoFailed(threadId: string, item: PendingInfo, error: unknown): Promise<void> {
    const code = errorCode(error) ?? (error instanceof Error ? error.name : null);
    logger.warn("could not refresh thread info", { thread_id: threadId, type: item.type, retries: item.retries, code });
    if (isNetworkError(error) && item.retries < INFO_MAX_RETRIES) {
      const dueAt = Date.now() + INFO_DELAY_MS * 2 ** item.retries; // 60s, 120s, 240s
      this.pendingInfo.set(threadId, { type: item.type, retries: item.retries + 1, dueAt });
      return;
    }
    this.pendingInfo.delete(threadId);
    this.abandonedInfo.set(threadId, Date.now());
    logger.error("giving up on thread info", { thread_id: threadId, type: item.type, code });
    if (Date.now() - this.lastInfoAlert < HOUR_MS) return;
    this.lastInfoAlert = Date.now();
    try {
      await this.notifier?.alert("thread_info_failed");
    } catch (alertError) {
      logger.error("could not send alert", { kind: "thread_info_failed", code: errorCode(alertError) ?? null });
    }
  }

  async flush(): Promise<void> {
    if (this.infoTimer) { clearTimeout(this.infoTimer); this.infoTimer = undefined; }
    await this.flushInfo(true);
  }
}
