import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { ThreadScope } from "./scope.js";

export type ApiKey = Readonly<{ id: string; name: string; scope: ThreadScope; canReadTasks: boolean; canWriteTasks: boolean; canDraft: boolean;
  /** Phát sự kiện (POST /v1/events). */
  canEmitEvents: boolean;
  /** Đọc sự kiện và đăng ký webhook loại khác message.created. */
  canReadEvents: boolean;
  /** Xin chạy việc nặng (còn phải chờ chủ tài khoản đồng ý). */
  canManage: boolean;
  /** Ghi chữ nghe được từ tin thoại (chỉ có tác dụng với key phạm vi tất cả). */
  canTranscribe: boolean }>;

export const generateKey = (): string => `zg_${randomBytes(32).toString("base64url")}`;
export const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");

const BEARER = /^Bearer (zg_[A-Za-z0-9_-]{43})$/i;

type KeyRow = {
  id: string; name: string; scope_all: boolean; scope_tags: string[]; scope_thread_ids: string[];
  can_read_tasks: boolean; can_write_tasks: boolean; can_draft: boolean; can_emit_events: boolean; can_read_events: boolean; can_manage: boolean; can_transcribe: boolean;
};
const KEY_COLUMNS = "id::text AS id, name, scope_all, scope_tags, scope_thread_ids, can_read_tasks, can_write_tasks, can_draft, can_emit_events, can_read_events, can_manage, can_transcribe";

const toKey = (row: KeyRow): ApiKey => ({
  id: row.id,
  name: row.name,
  scope: { all: row.scope_all, tags: row.scope_tags, threadIds: row.scope_thread_ids },
  canReadTasks: row.can_read_tasks,
  canWriteTasks: row.can_write_tasks,
  canDraft: row.can_draft,
  canEmitEvents: row.can_emit_events,
  canReadEvents: row.can_read_events,
  canManage: row.can_manage,
  canTranscribe: row.can_transcribe,
});

/** Quyền hiện tại của một key còn dùng; null khi đã thu hồi. Dùng khi việc chạy sau lúc key gọi (xác nhận việc nặng). */
export async function keyById(pool: Pool, id: string): Promise<ApiKey | null> {
  const found = await pool.query<KeyRow>(`SELECT ${KEY_COLUMNS} FROM api_keys WHERE id = $1 AND revoked_at IS NULL`, [id]);
  return found.rows[0] ? toKey(found.rows[0]) : null;
}

/** Tra theo sha256: DB không giữ key thô. Key đã thu hồi coi như không tồn tại. */
export async function authenticate(pool: Pool, header: string | undefined): Promise<ApiKey | null> {
  const key = header ? BEARER.exec(header)?.[1] : undefined;
  if (!key) return null;
  const found = await pool.query<KeyRow & { stale: boolean }>(
    `SELECT ${KEY_COLUMNS}, coalesce(last_used_at < now() - interval '1 minute', true) AS stale FROM api_keys WHERE key_hash=$1 AND revoked_at IS NULL`,
    [hashKey(key)],
  );
  const row = found.rows[0];
  if (!row) return null;
  if (row.stale) {
    try {
      // Điều kiện lặp lại ở đây để nhiều request cùng lúc vẫn chỉ ghi một lần mỗi phút.
      await pool.query("UPDATE api_keys SET last_used_at=now() WHERE id=$1 AND coalesce(last_used_at < now() - interval '1 minute', true)", [row.id]);
    } catch (error) {
      logger.warn("could not record key use", { code: errorCode(error) ?? null });
    }
  }
  return toKey(row);
}
