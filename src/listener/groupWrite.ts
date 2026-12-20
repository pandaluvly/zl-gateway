import type { Pool, PoolClient } from "pg";
import type { GroupInfo } from "../zalo/zcaTypes.js";
import { groupMemberCount, isCompleteMemberList, knownGroupMembers } from "./groupMembers.js";

type Queryable = Pick<PoolClient, "query">;

/**
 * Ghi một group (thread + tag + people + members) bằng client đã nằm trong transaction.
 * `accountId` có giá trị: đồng bộ danh bạ, INSERT thread nếu chưa có.
 * `accountId` null: làm mới thông tin, chỉ UPDATE thread đã có.
 * Người không còn trong danh sách bị đánh dấu rời, nhưng chỉ khi danh sách đủ (isCompleteMemberList).
 */
export async function upsertGroupInfo(client: Queryable, accountId: number | null, id: string, group: GroupInfo): Promise<void> {
  const members = knownGroupMembers(group);
  const memberCount = groupMemberCount(group, members);
  if (accountId !== null) {
    const creator = group.creatorId ? String(group.creatorId) : null;
    await client.query("INSERT INTO threads (id,account_id,type,name,creator_uid,zalo_created_at,member_count,info_synced_at) VALUES ($1,$2,'group',$3,$4,to_timestamp($5::double precision/1000),$6,now()) ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,creator_uid=EXCLUDED.creator_uid,zalo_created_at=EXCLUDED.zalo_created_at,member_count=EXCLUDED.member_count,info_synced_at=now(),updated_at=now()", [id, accountId, group.name ?? null, creator, group.createdTime ?? null, memberCount]);
    await client.query("INSERT INTO thread_tags (thread_id,tag,source) SELECT $1,tag,'rule' FROM tag_rules WHERE active AND coalesce($2,'') ~* name_regex ON CONFLICT DO NOTHING", [id, group.name ?? null]);
  } else {
    const name = String(group.name ?? "");
    await client.query("UPDATE threads SET name=nullif($2,''), creator_uid=$3, member_count=$4, zalo_created_at=to_timestamp($5::double precision/1000), info_synced_at=now(), updated_at=now() WHERE id=$1", [id, name, group.creatorId ?? null, memberCount, group.createdTime ?? null]);
    await client.query("INSERT INTO thread_tags (thread_id,tag,source) SELECT $1,tag,'rule' FROM tag_rules WHERE active AND $2 ~* name_regex ON CONFLICT DO NOTHING", [id, name]);
  }
  // Thứ tự uid cố định: hai transaction ghi chung người theo cùng thứ tự thì không khoá chéo nhau.
  const ordered = [...members].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [uid, role] of ordered) {
    await client.query("INSERT INTO people (uid,first_seen_at,last_seen_at) VALUES ($1,now(),now()) ON CONFLICT (uid) DO UPDATE SET last_seen_at=now()", [uid]);
    await client.query("INSERT INTO members (thread_id,uid,role,left_at) VALUES ($1,$2,$3,null) ON CONFLICT (thread_id,uid) DO UPDATE SET role=EXCLUDED.role,left_at=null", [id, uid, role]);
  }
  if (isCompleteMemberList(group)) {
    await client.query("UPDATE members SET left_at=now() WHERE thread_id=$1 AND left_at IS NULL AND NOT (uid = ANY($2::text[]))", [id, [...members.keys()]]);
  }
}

/** Ghi một group trong MỘT transaction riêng: lỗi giữa chừng thì rollback, không ghi dở. */
export async function writeGroupInfo(pool: Pool, accountId: number | null, id: string, group: GroupInfo): Promise<void> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    await upsertGroupInfo(client, accountId, id, group);
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      broken = true; // kết nối hỏng thì bỏ hẳn, đừng trả lại pool
    }
    throw error;
  } finally {
    client.release(broken ? true : undefined);
  }
}
