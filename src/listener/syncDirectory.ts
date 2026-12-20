import type { Pool } from "pg";
import type { ZaloRateLimit } from "../zalo/rateLimit.js";
import { knownGroupMembers } from "./groupMembers.js";
import { writeGroupInfo } from "./groupWrite.js";

export async function syncDirectory(pool: Pool, accountId: number, api: ZaloRateLimit, force = false): Promise<boolean> {
  const state = await pool.query<{ directory_synced_at: Date | null; has_threads: boolean }>(
    "SELECT directory_synced_at, EXISTS (SELECT 1 FROM threads WHERE account_id=$1) AS has_threads FROM accounts WHERE id=$1",
    [accountId],
  );
  const last = state.rows[0]?.directory_synced_at;
  const hasThreads = state.rows[0]?.has_threads ?? false;
  if (!force && hasThreads && last && Date.now() - last.getTime() < 7 * 24 * 60 * 60 * 1000) return false;
  const all = await api.getAllGroups();
  const ids = Object.keys((all.gridVerMap as Record<string, unknown> | undefined) ?? {});
  const groups = await api.getGroupInfo(ids);
  const people = new Set<string>();
  for (const [id, group] of Object.entries(groups)) {
    await writeGroupInfo(pool, accountId, id, group);
    for (const uid of knownGroupMembers(group).keys()) people.add(uid);
  }
  const profiles = await api.getUserInfo([...people]);
  for (const [uid, profile] of Object.entries(profiles)) await pool.query("INSERT INTO people (uid,display_name,zalo_name,first_seen_at,last_seen_at) VALUES ($1,$2,$3,now(),now()) ON CONFLICT (uid) DO UPDATE SET display_name=EXCLUDED.display_name,zalo_name=EXCLUDED.zalo_name,last_seen_at=now()", [uid.replace(/_0$/, ""), profile.displayName ?? null, profile.zaloName ?? null]);
  await pool.query("UPDATE accounts SET directory_synced_at=now(),updated_at=now() WHERE id=$1", [accountId]);
  return true;
}
