// Thao tác quản trị cho CLI: key, nhãn, luật nhãn, biệt danh.
import type { Pool } from "pg";
import { generateKey, hashKey } from "./api/keys.js";
import { errorCode } from "./errors.js";

/** Lỗi do người gõ lệnh; CLI in `message` rồi thoát mã 1. */
export class AdminError extends Error {}

const TAG = /^[a-z0-9-]+$/;

function checkTag(tag: string): void {
  if (!TAG.test(tag)) throw new AdminError(`Nhãn "${tag}" không hợp lệ: chỉ dùng chữ thường a-z, số và dấu gạch nối.`);
}

export type NewKey = Readonly<{
  name: string; all: boolean; tags: string[]; threadIds: string[];
  /** Đọc và ghi việc; kéo theo quyền đọc. */
  canWriteTasks?: boolean;
  /** Chỉ đọc việc. */
  canReadTasks?: boolean;
  /** Tạo, sửa, bỏ nháp tin và bấm gửi (gửi thật còn phụ thuộc SEND_MODE). */
  canDraft?: boolean;
  /** Phát sự kiện (POST /v1/events). `--all` không tự bật. */
  canEmitEvents?: boolean;
  /** Đọc sự kiện và đăng ký webhook sự kiện. `--all` không tự bật. */
  canReadEvents?: boolean;
  /** Xin chạy việc nặng; kéo theo quyền nháp. `--all` không tự bật. */
  canManage?: boolean;
  /** Ghi chữ nghe được từ tin thoại; phải kèm --all. `--all` không tự bật. */
  canTranscribe?: boolean;
}>;

export async function createKey(pool: Pool, {
  name, all, tags, threadIds, canWriteTasks = false, canReadTasks = false, canDraft = false, canEmitEvents = false, canReadEvents = false, canManage = false, canTranscribe = false,
}: NewKey): Promise<{ key: string; warnings: string[] }> {
  if (all && (tags.length > 0 || threadIds.length > 0)) throw new AdminError("Đã dùng --all thì không kèm --tags hay --threads.");
  if (!all && tags.length === 0 && threadIds.length === 0) throw new AdminError("Chọn phạm vi: --all, --tags hoặc --threads.");
  if (canTranscribe && !all) throw new AdminError("--transcribe phải đi với --all.");
  tags.forEach(checkTag);

  // Chỉ cảnh báo: cấp key trước khi nhãn hay thread xuất hiện là hợp lệ, nhưng thường là do gõ sai.
  const missing = await pool.query<{ kind: string; value: string }>(
    `SELECT 'nhãn' AS kind, v AS value FROM unnest($1::text[]) v WHERE NOT EXISTS (SELECT 1 FROM tags WHERE name = v)
     UNION ALL SELECT 'thread', v FROM unnest($2::text[]) v WHERE NOT EXISTS (SELECT 1 FROM threads WHERE id = v)`,
    [tags, threadIds],
  );

  const key = generateKey();
  try {
    await pool.query(
      `INSERT INTO api_keys (name,key_hash,scope_all,scope_tags,scope_thread_ids,can_write_tasks,can_read_tasks,can_draft,can_emit_events,can_read_events,can_manage,can_transcribe)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [name, hashKey(key), all, tags, threadIds, canWriteTasks, canWriteTasks || canReadTasks, canDraft || canManage, canEmitEvents, canReadEvents, canManage, canTranscribe],
    );
  } catch (error) {
    if (errorCode(error) === "23505") throw new AdminError(`Tên "${name}" đã có key (kể cả key đã thu hồi). Chọn tên khác.`);
    throw error;
  }
  return { key, warnings: missing.rows.map((row) => `Chưa có ${row.kind} "${row.value}", kiểm lại xem có gõ sai không.`) };
}

export async function listKeys(pool: Pool) {
  const result = await pool.query<{
    name: string; scope_all: boolean; scope_tags: string[]; scope_thread_ids: string[]; can_read_tasks: boolean; can_write_tasks: boolean; can_draft: boolean;
    can_emit_events: boolean; can_read_events: boolean; can_manage: boolean; can_transcribe: boolean; created_at: Date; last_used_at: Date | null; revoked_at: Date | null;
  }>(
    "SELECT name,scope_all,scope_tags,scope_thread_ids,can_read_tasks,can_write_tasks,can_draft,can_emit_events,can_read_events,can_manage,can_transcribe,created_at,last_used_at,revoked_at FROM api_keys ORDER BY id",
  );
  return result.rows;
}

export type Grant = Readonly<{ canWriteTasks?: boolean; canReadTasks?: boolean; canDraft?: boolean; canEmitEvents?: boolean; canReadEvents?: boolean; canManage?: boolean; canTranscribe?: boolean }>;

/**
 * Bật thêm quyền cho key đang dùng: không đổi giá trị key, không tắt quyền nào.
 * `canWriteTasks` kéo theo quyền đọc việc, như key:create; `canManage` kéo theo quyền nháp.
 */
export async function grantKey(pool: Pool, name: string, { canWriteTasks = false, canReadTasks = false, canDraft = false, canEmitEvents = false, canReadEvents = false, canManage = false, canTranscribe = false }: Grant): Promise<void> {
  if (![canWriteTasks, canReadTasks, canDraft, canEmitEvents, canReadEvents, canManage, canTranscribe].some(Boolean)) {
    throw new AdminError("Chọn ít nhất một quyền: --events, --events-read, --tasks, --tasks-read, --outbox, --manage, --transcribe.");
  }
  const result = await pool.query(
    `UPDATE api_keys SET can_write_tasks = can_write_tasks OR $2, can_read_tasks = can_read_tasks OR $2 OR $3,
       can_draft = can_draft OR $4 OR $7, can_emit_events = can_emit_events OR $5, can_read_events = can_read_events OR $6, can_manage = can_manage OR $7,
       can_transcribe = can_transcribe OR $8
     WHERE name = $1 AND revoked_at IS NULL AND (scope_all OR NOT $8) RETURNING id`,
    [name, canWriteTasks, canReadTasks, canDraft, canEmitEvents, canReadEvents, canManage, canTranscribe],
  );
  if (result.rows.length > 0) return;
  const revoked = await pool.query<{ active: boolean }>("SELECT revoked_at IS NULL AS active FROM api_keys WHERE name = $1", [name]);
  if (revoked.rows[0]?.active) throw new AdminError(`Key "${name}" không phải phạm vi tất cả nên không cấp --transcribe được.`);
  throw new AdminError(revoked.rows.length > 0 ? `Key "${name}" đã thu hồi, không cấp thêm quyền được.` : `Không có key nào tên "${name}".`);
}

export async function revokeKey(pool: Pool, name: string): Promise<void> {
  const result = await pool.query("UPDATE api_keys SET revoked_at=now() WHERE name=$1 AND revoked_at IS NULL RETURNING id", [name]);
  if (result.rows.length === 0) throw new AdminError(`Không có key đang dùng nào tên "${name}".`);
}

export async function listTags(pool: Pool) {
  const tags = await pool.query<{ name: string; threads: number }>(
    "SELECT t.name, count(tt.thread_id)::int AS threads FROM tags t LEFT JOIN thread_tags tt ON tt.tag = t.name GROUP BY t.name ORDER BY t.name",
  );
  const rules = await pool.query<{ tag: string; name_regex: string; active: boolean }>("SELECT tag,name_regex,active FROM tag_rules ORDER BY id");
  return { tags: tags.rows, rules: rules.rows, membershipRules: await listMembershipRules(pool) };
}

async function requireThread(pool: Pool, threadId: string): Promise<string | null> {
  const result = await pool.query<{ name: string | null }>("SELECT name FROM threads WHERE id=$1", [threadId]);
  const thread = result.rows[0];
  if (!thread) throw new AdminError(`Không có thread "${threadId}".`);
  return thread.name;
}

const ensureTag = (pool: Pool, tag: string) => pool.query("INSERT INTO tags (name) VALUES ($1) ON CONFLICT DO NOTHING", [tag]);

export async function addTag(pool: Pool, threadId: string, tag: string): Promise<void> {
  checkTag(tag);
  await requireThread(pool, threadId);
  await ensureTag(pool, tag);
  await pool.query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ($1,$2,'manual') ON CONFLICT (thread_id,tag) DO UPDATE SET source='manual'", [threadId, tag]);
}

/** Trả các luật còn khớp tên thread: chúng sẽ gắn lại nhãn ở lần đồng bộ hoặc đổi tên sau. */
export async function removeTag(pool: Pool, threadId: string, tag: string): Promise<string[]> {
  const name = await requireThread(pool, threadId);
  const removed = await pool.query("DELETE FROM thread_tags WHERE thread_id=$1 AND tag=$2 RETURNING tag", [threadId, tag]);
  if (removed.rows.length === 0) throw new AdminError(`Thread "${threadId}" không có nhãn "${tag}".`);
  const rules = await pool.query<{ name_regex: string }>("SELECT name_regex FROM tag_rules WHERE active AND tag=$1 AND $2::text ~* name_regex ORDER BY id", [tag, name]);
  return rules.rows.map((row) => row.name_regex);
}

export async function addTagRule(pool: Pool, tag: string, regex: string): Promise<void> {
  checkTag(tag);
  let matchesEmpty: boolean | undefined;
  try {
    // Chạy thử bằng chính toán tử sẽ dùng khi gắn nhãn: cú pháp regex của Postgres khác JavaScript.
    matchesEmpty = (await pool.query<{ matches: boolean }>("SELECT '' ~* $1 AS matches", [regex])).rows[0]?.matches;
  } catch (error) {
    if (errorCode(error)?.startsWith("22")) throw new AdminError("Postgres không đọc được regex này.");
    throw error;
  }
  // Vd "bep|" khớp mọi tên, tức là mở mọi group cho key có nhãn đó.
  if (matchesEmpty) throw new AdminError("Regex khớp cả chuỗi rỗng nên sẽ gắn nhãn cho mọi thread. Viết hẹp lại.");
  await ensureTag(pool, tag);
  await pool.query("INSERT INTO tag_rules (tag,name_regex) VALUES ($1,$2)", [tag, regex]);
}

/** Áp mọi luật đang bật cho mọi thread. Chỉ thêm, không gỡ nhãn nào. */
export async function applyTagRules(pool: Pool): Promise<number> {
  const result = await pool.query(
    `INSERT INTO thread_tags (thread_id,tag,source)
     SELECT DISTINCT t.id, r.tag, 'rule' FROM threads t JOIN tag_rules r ON r.active AND t.name ~* r.name_regex
     ON CONFLICT DO NOTHING RETURNING thread_id`,
  );
  return result.rows.length;
}

export type MembershipRule = Readonly<{ group_tag: string; dm_tag: string; active: boolean }>;

export async function addMembershipRule(pool: Pool, groupTag: string, dmTag: string): Promise<void> {
  checkTag(groupTag);
  checkTag(dmTag);
  await ensureTag(pool, groupTag);
  await ensureTag(pool, dmTag);
  try {
    await pool.query("INSERT INTO membership_tag_rules (group_tag,dm_tag) VALUES ($1,$2)", [groupTag, dmTag]);
  } catch (error) {
    if (errorCode(error) === "23505") throw new AdminError(`Đã có luật thành viên "${groupTag}" → "${dmTag}".`);
    throw error;
  }
}

export async function listMembershipRules(pool: Pool): Promise<MembershipRule[]> {
  const result = await pool.query<MembershipRule>("SELECT group_tag,dm_tag,active FROM membership_tag_rules ORDER BY id");
  return result.rows;
}

export async function removeMembershipRule(pool: Pool, groupTag: string, dmTag: string): Promise<void> {
  const result = await pool.query("DELETE FROM membership_tag_rules WHERE group_tag=$1 AND dm_tag=$2 RETURNING id", [groupTag, dmTag]);
  if (result.rows.length === 0) throw new AdminError(`Không có luật thành viên "${groupTag}" → "${dmTag}".`);
}

/**
 * Gắn `dm_tag` cho chat riêng (thread `user`) của người đang là thành viên của group mang `group_tag`.
 * Chỉ thêm, không gỡ nhãn nào. Có `threadId` thì chỉ xét đúng chat riêng đó. Trả số nhãn mới.
 */
export async function applyMembershipRules(pool: Pool, threadId?: string): Promise<number> {
  const result = await pool.query(
    `INSERT INTO thread_tags (thread_id,tag,source)
     SELECT DISTINCT u.id, r.dm_tag, 'membership'
     FROM membership_tag_rules r
     JOIN thread_tags g ON g.tag = r.group_tag
     JOIN threads gt ON gt.id = g.thread_id AND gt.type = 'group'
     JOIN members m ON m.thread_id = gt.id AND m.left_at IS NULL
     JOIN threads u ON u.id = m.uid AND u.type = 'user'
     WHERE r.active AND ($1::text IS NULL OR u.id = $1)
     ON CONFLICT DO NOTHING RETURNING thread_id`,
    [threadId ?? null],
  );
  return result.rows.length;
}

export async function addAlias(pool: Pool, uid: string, alias: string, note: string | null): Promise<void> {
  const result = await pool.query("INSERT INTO people_aliases (uid,alias,note) SELECT uid,$2,$3 FROM people WHERE uid=$1 RETURNING id", [uid, alias, note]);
  if (result.rows.length === 0) throw new AdminError(`Không có người nào có uid "${uid}".`);
}
