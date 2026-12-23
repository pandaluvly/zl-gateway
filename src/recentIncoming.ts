// Chốt "có người nhắn gần đây" dùng chung cho gửi tin (outbox) và thao tác mà người khác thấy (actions):
// gateway không chủ động tìm tới cuộc chat đã im lặng, tránh làm phiền khách và tránh Zalo coi là spam.
import type { PoolClient } from "pg";

export const INCOMING_DAYS = 30;

/**
 * Cuộc chat có tin của người khác trong 30 ngày không. `sessionUid`: uid của phiên đang chạy, nếu có.
 * Tin tự gửi được zca-js ghi uidFrom = uid của mình; "0" là giá trị thô trước khi zca-js đổi.
 */
export async function hasRecentIncoming(db: PoolClient, threadId: string, ownerUid: string | null, sessionUid: string | null): Promise<boolean> {
  const own = [ownerUid, sessionUid, "0"].filter((uid): uid is string => !!uid);
  const incoming = await db.query(
    `SELECT 1 FROM messages m WHERE m.thread_id = $1 AND m.ts > now() - make_interval(days => $2)
       AND m.sender_uid IS NOT NULL AND m.sender_uid <> ALL($3::text[]) LIMIT 1`,
    [threadId, INCOMING_DAYS, own],
  );
  return incoming.rows.length > 0;
}
