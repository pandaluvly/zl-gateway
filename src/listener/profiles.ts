// Tên người trong danh bạ (spec 2026-12-30): hỏi Zalo từng ít một, có gì ghi nấy, tắt giữa chừng thì lần sau chạy tiếp.
// Không log tên, không log message của lỗi.
import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { ZaloRateLimit } from "../zalo/rateLimit.js";
import type { ProfileInfo } from "../zalo/zcaTypes.js";

const BATCH = 20;
/** Zalo chặn sau khoảng 70 lượt hỏi liền nhau (đo 29/12/2026). Giữ dưới mức đó, chừa phần cho việc khác. */
const BATCHES_PER_HOUR = 40;
const PASS_EVERY_MS = 3_600_000;
const REFRESH_DAYS = 7;

const text = (value: unknown): string | null => typeof value === "string" && value.trim() !== "" ? value : null;
type Names = Pick<ProfileInfo, "displayName" | "zaloName">;

/** `zaloName` là tên người đó tự đặt; `displayName` là tên chủ tài khoản thấy: tên lưu trong máy hay gợi nhớ, không có thì giống `zaloName`. */
export async function writeProfile(pool: Pick<Pool, "query">, uid: string, profile: Partial<Names>): Promise<void> {
  const zalo = text(profile.zaloName), shown = text(profile.displayName);
  if (zalo === null && shown === null) return; // hồ sơ rỗng: giữ tên đang có
  await pool.query(
    `INSERT INTO people (uid,display_name,zalo_name,contact_name,profile_synced_at,first_seen_at,last_seen_at) VALUES ($1,$2,$2,$3,now(),now(),now())
     ON CONFLICT (uid) DO UPDATE SET display_name=coalesce(EXCLUDED.display_name,people.display_name), zalo_name=coalesce(EXCLUDED.zalo_name,people.zalo_name),
       contact_name=EXCLUDED.contact_name, profile_synced_at=now()`,
    [uid, zalo, shown === zalo ? null : shown],
  );
}

/** Người cần hỏi, trong số lượt còn lại của giờ này. Chưa hỏi lần nào trước; rồi người có chat riêng, người chưa có tên, người ở nhóm còn hoạt động. */
async function due(pool: Pick<Pool, "query">): Promise<string[]> {
  const asked = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM people WHERE profile_synced_at > now() - interval '1 hour'");
  const batches = BATCHES_PER_HOUR - Math.ceil((asked.rows[0]?.count ?? 0) / BATCH);
  if (batches <= 0) return [];
  // random(): một nhóm uid làm Zalo báo lỗi không chặn mãi những người còn lại.
  const found = await pool.query<{ uid: string }>(
    `SELECT p.uid FROM people p
       LEFT JOIN threads d ON d.id = p.uid AND d.type = 'user'
       LEFT JOIN (SELECT m.uid, coalesce(bool_or(t.last_message_at > now() - interval '30 days'), false) AS active
                  FROM members m JOIN threads t ON t.id = m.thread_id WHERE m.left_at IS NULL GROUP BY m.uid) g ON g.uid = p.uid
     WHERE (p.profile_synced_at IS NULL OR p.profile_synced_at < now() - make_interval(days => $1)) AND (d.id IS NOT NULL OR g.uid IS NOT NULL)
     ORDER BY p.profile_synced_at IS NOT NULL, d.id IS NULL, p.display_name IS NOT NULL, coalesce(g.active, false) DESC, random() LIMIT $2`,
    [REFRESH_DAYS, batches * BATCH],
  );
  return found.rows.map(({ uid }) => uid);
}

export class ProfileSync {
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly pool: Pool, private readonly queue: Pick<ZaloRateLimit, "getProfiles">) {}

  /** Chạy ngay một lượt, rồi mỗi giờ một lượt. Khởi động lại nhiều lần trong một giờ cũng không vượt số lượt: đếm từ database. */
  start(): void {
    if (this.stopped) return;
    void this.pass().catch((error: unknown) => {
      logger.warn("profile sync could not use the database", { code: errorCode(error) ?? null });
    }).finally(() => {
      if (this.stopped) return;
      this.timer = setTimeout(() => this.start(), PASS_EVERY_MS);
      this.timer.unref();
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** Một lượt. Zalo báo lỗi thì dừng, giữ phần đã ghi, chờ lượt sau; không thử lại ngay. */
  async pass(): Promise<{ asked: number; failed: boolean }> {
    const uids = await due(this.pool);
    let asked = 0, failed = false;
    for (let i = 0; i < uids.length && !this.stopped; i += BATCH) {
      const batch = uids.slice(i, i + BATCH);
      let profiles: Record<string, Partial<Names>>;
      try {
        profiles = await this.queue.getProfiles(batch);
      } catch (error) {
        failed = true;
        logger.warn("profile sync paused until the next pass", { asked, name: error instanceof Error ? error.name : null, code: errorCode(error) ?? null });
        break;
      }
      if (this.stopped) break;
      const wanted = new Set(batch);
      for (const [key, profile] of Object.entries(profiles)) {
        const uid = key.replace(/_0$/, "");
        if (wanted.has(uid)) await writeProfile(this.pool, uid, profile);
      }
      // Người Zalo không trả lời cũng tính là đã hỏi, để không hỏi lại mỗi giờ.
      await this.pool.query("UPDATE people SET profile_synced_at=now() WHERE uid = ANY($1::text[])", [batch]);
      asked += batch.length;
    }
    if (asked > 0 && !failed) logger.info("profile sync pass finished", { asked });
    return { asked, failed };
  }
}
