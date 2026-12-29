import type { Pool } from "pg";
import type { ZaloRateLimit } from "../zalo/rateLimit.js";
import { writeGroupInfo } from "./groupWrite.js";

/** Nhóm và thành viên. Tên từng người do ProfileSync (profiles.ts) hỏi dần. */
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
  for (const [id, group] of Object.entries(groups)) await writeGroupInfo(pool, accountId, id, group);
  await pool.query("UPDATE accounts SET directory_synced_at=now(),updated_at=now() WHERE id=$1", [accountId]);
  return true;
}
