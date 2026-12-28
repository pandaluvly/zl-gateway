// Bảng action_confirmations: xin, trả lời, hết hạn. Chỉ đụng database, không chạy thao tác nào: CLI dùng được file này
// mà không nạp module actions (test/read-only-source.test.ts).
import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export const CONFIRM_LIMITS = Object.freeze({ minutes: 10, perDay: 10, stuckMinutes: 10 });

export type ConfirmChannel = "cli" | "telegram" | "webhook";
export type Confirmation = { id: string; action_id: string; key_id: string; channel: ConfirmChannel; params_hash: string; summary: string; message_id: string | null; expires_at: Date };
const COLUMNS = "id::text AS id, action_id::text AS action_id, key_id::text AS key_id, channel, params_hash, summary, message_id::text AS message_id, expires_at";
const CONFIRM_LOCK = "zalo_gateway_confirm";

export const newNonce = (): string => randomBytes(16).toString("base64url");
export const hashNonce = (nonce: string): string => createHash("sha256").update(nonce).digest("hex");

/** Băm nội dung thao tác ngay trong Postgres: jsonb ra chữ luôn cùng thứ tự khoá. `a` là zalo_actions. */
export const PARAMS_HASH_SQL = `encode(sha256(convert_to(jsonb_build_array(a.id, a.action, a.thread_id, a.params, a.target)::text, 'UTF8')), 'hex')`;

export type OpenResult = { ok: true; confirmation: Confirmation } | { ok: false; reason: "not_draft" | "daily_limit" };

async function inTransaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

/** Nháp → `waiting_confirm`, kèm một yêu cầu mới. `shownHash`: băm của đúng bản đã dựng `summary`; nháp đổi từ lúc đó thì không xin. Yêu cầu chưa tới được chủ tài khoản thì không tính vào trần ngày. */
export async function openConfirmation(pool: Pool, input: { actionId: string; keyId: string; channel: ConfirmChannel; nonceHash: string | null; summary: string; shownHash: string }): Promise<OpenResult> {
  return inTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [CONFIRM_LOCK]);
    const moved = await db.query<{ params_hash: string }>(
      `UPDATE zalo_actions a SET status = 'waiting_confirm', error = NULL WHERE a.id = $1 AND a.status = 'draft' AND ${PARAMS_HASH_SQL} = $2 RETURNING ${PARAMS_HASH_SQL} AS params_hash`, [input.actionId, input.shownHash]);
    const row = moved.rows[0];
    if (!row) return { ok: false, reason: "not_draft" };
    const inserted = await db.query<Confirmation>(
      `INSERT INTO action_confirmations (action_id, key_id, channel, nonce_hash, params_hash, summary, expires_at)
       SELECT $1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7)
       WHERE (SELECT count(*) FROM action_confirmations WHERE created_at > now() - interval '24 hours' AND status <> 'undelivered') < $8 RETURNING ${COLUMNS}`,
      [input.actionId, input.keyId, input.channel, input.nonceHash, row.params_hash, input.summary, CONFIRM_LIMITS.minutes, CONFIRM_LIMITS.perDay]);
    if (!inserted.rows[0]) {
      await db.query("UPDATE zalo_actions SET status = 'draft' WHERE id = $1", [input.actionId]);
      return { ok: false, reason: "daily_limit" };
    }
    return { ok: true, confirmation: inserted.rows[0] };
  });
}

export async function saveMessageId(pool: Pool, id: string, messageId: number | string): Promise<void> {
  await pool.query("UPDATE action_confirmations SET message_id = $2 WHERE id = $1", [id, messageId]);
}

/** Không gửi được yêu cầu: trả thao tác về nháp. False khi chủ tài khoản đã kịp trả lời (tin tới nơi mà câu trả lời của Telegram bị mất). */
export async function markUndelivered(pool: Pool, id: string): Promise<boolean> {
  const result = await pool.query(
    `WITH c AS (UPDATE action_confirmations SET status = 'undelivered' WHERE id = $1 AND status = 'pending' RETURNING action_id)
     UPDATE zalo_actions a SET status = 'draft' FROM c WHERE a.id = c.action_id AND a.status = 'waiting_confirm' RETURNING a.id`, [id]);
  return result.rows.length > 0;
}

/** Tìm yêu cầu bằng mã dùng một lần (Telegram, webhook) hoặc đúng yêu cầu vừa đọc trên màn hình (CLI); mỗi cách chỉ dùng được cho đúng kênh của nó. */
export type ConfirmRef = Readonly<{ channel: "telegram" | "webhook"; nonce: string }> | Readonly<{ confirmationId: string }>;

/** Ghi câu trả lời, đúng một lần. Null: không có, đã trả lời, hoặc đã hết hạn. */
export async function answerConfirmation(pool: Pool, ref: ConfirmRef, approve: boolean): Promise<Confirmation | null> {
  const [where, value, channel] = "nonce" in ref ? ["nonce_hash = $1", hashNonce(ref.nonce), ref.channel] : ["id = $1", ref.confirmationId, "cli"];
  const answered = await pool.query<Confirmation>(
    `WITH c AS (
       UPDATE action_confirmations SET status = $2, answered_at = now() WHERE ${where} AND channel = $3 AND status = 'pending' AND expires_at > now() RETURNING *
     ), a AS (
       UPDATE zalo_actions SET status = 'rejected', error = 'confirm_declined' FROM c WHERE zalo_actions.id = c.action_id AND c.status = 'declined' AND zalo_actions.status = 'waiting_confirm'
     ) SELECT ${COLUMNS} FROM c`,
    [value, approve ? "approved" : "declined", channel]);
  return answered.rows[0] ?? null;
}

/** Lấy một yêu cầu đã được đồng ý để chạy; lấy rồi thì không ai lấy lại được, kể cả khi gateway sập giữa chừng. Chỉ kênh đang bật: đổi kênh thì yêu cầu cũ tự hết hạn. */
export async function claimApproved(pool: Pool, channel: ConfirmChannel): Promise<Confirmation | null> {
  const claimed = await pool.query<Confirmation>(
    `UPDATE action_confirmations SET status = 'used', used_at = now()
     WHERE id = (SELECT id FROM action_confirmations WHERE status = 'approved' AND channel = $2 AND answered_at > now() - make_interval(mins => $1) ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING ${COLUMNS}`, [CONFIRM_LIMITS.minutes, channel]);
  return claimed.rows[0] ?? null;
}

/** Hết hạn (chưa trả lời, hoặc đồng ý mà gateway không chạy kịp): thao tác bị bỏ, không chạy. */
export async function expireConfirmations(pool: Pool): Promise<void> {
  await pool.query(
    `WITH c AS (
       UPDATE action_confirmations SET status = 'expired'
       WHERE (status = 'pending' AND expires_at <= now()) OR (status = 'approved' AND answered_at <= now() - make_interval(mins => $1)) RETURNING *
     ), a AS (
       UPDATE zalo_actions SET status = 'rejected', error = 'confirm_expired' FROM c WHERE zalo_actions.id = c.action_id AND zalo_actions.status = 'waiting_confirm'
     ) SELECT count(*) FROM c`, [CONFIRM_LIMITS.minutes]);
  // Gateway sập sau khi lấy yêu cầu mà chưa chạy: thao tác chưa hề tới Zalo (tới Zalo thì đã là `approved`).
  await pool.query(
    `UPDATE zalo_actions a SET status = 'rejected', error = 'confirm_interrupted' WHERE a.status = 'waiting_confirm'
       AND NOT EXISTS (SELECT 1 FROM action_confirmations c WHERE c.action_id = a.id
         AND (c.status IN ('pending', 'approved') OR (c.status = 'used' AND c.used_at > now() - make_interval(mins => $1))))`, [CONFIRM_LIMITS.stuckMinutes]);
}

/** App rút lại thao tác đang chờ. */
export async function cancelConfirmations(pool: Pool, actionId: string): Promise<void> {
  await pool.query("UPDATE action_confirmations SET status = 'cancelled' WHERE action_id = $1 AND status IN ('pending', 'approved')", [actionId]);
}

export async function saveOutcome(pool: Pool, id: string, outcome: string): Promise<void> {
  await pool.query("UPDATE action_confirmations SET outcome = $2 WHERE id = $1", [id, outcome]);
}

export type Ended = { id: string; action_id: string; message_id: string; summary: string; confirmation_status: string; outcome: string | null; status: string; error: string | null; result: unknown };

/**
 * Lấy các yêu cầu của kênh đang bật đã ngã ngũ mà chủ tài khoản chưa thấy kết quả. Lấy rồi mà không gọi markSettled thì được đưa ra lại sau
 * 10, 20, 40 giây… tối đa 8 lần. Gồm cả yêu cầu gateway sập giữa chừng,
 * và yêu cầu bị rút lúc tin còn đang gửi (mã tin về sau).
 */
export async function takeEnded(pool: Pool, channel: "telegram" | "webhook"): Promise<Ended[]> {
  return (await pool.query<Ended>(
    `UPDATE action_confirmations c SET settle_attempts = c.settle_attempts + 1, settle_after = now() + make_interval(secs => 10 * 2 ^ c.settle_attempts) FROM zalo_actions a
     WHERE a.id = c.action_id AND c.channel = $1 AND c.settled_at IS NULL AND c.message_id IS NOT NULL
       AND c.settle_attempts < 8 AND (c.settle_after IS NULL OR c.settle_after <= now())
       AND (c.status IN ('declined', 'expired', 'cancelled') OR (c.status = 'used' AND (c.outcome IS NOT NULL OR a.status IN ('done', 'failed', 'rejected'))))
     RETURNING c.id::text AS id, c.action_id::text AS action_id, c.message_id::text AS message_id, c.summary, c.status AS confirmation_status, c.outcome, a.status, a.error, a.result`, [channel])).rows;
}

export async function markSettled(pool: Pool, id: string): Promise<void> {
  await pool.query("UPDATE action_confirmations SET settled_at = now() WHERE id = $1", [id]);
}

export async function pendingConfirmations(pool: Pool, channel: ConfirmChannel): Promise<Confirmation[]> {
  return (await pool.query<Confirmation>(
    `SELECT ${COLUMNS} FROM action_confirmations WHERE channel = $1 AND status = 'pending' AND expires_at > now() ORDER BY id`, [channel])).rows;
}
