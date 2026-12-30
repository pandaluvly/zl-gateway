// Tên người trong danh bạ (spec 2026-12-30): hỏi Zalo từng ít một, có gì ghi nấy, tắt giữa chừng thì lần sau chạy tiếp.
// Không log tên, không log message của lỗi.
import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { ZaloRateLimit } from "../zalo/rateLimit.js";
import type { ProfileInfo } from "../zalo/zcaTypes.js";

const BATCH = 20;
/** Lô bị từ chối thì lần sau hỏi những người đó theo lô nhỏ hơn, rồi từng người. */
const SMALL_BATCH = 5;
/** Lô bị từ chối thì hỏi thử chừng này người trong lô, từng người một, để biết Zalo chặn hẳn hay chỉ chê lô đó. */
const PROBES = 2;
/** Chừng này người liền nhau hỏi riêng mà vẫn bị từ chối thì dừng lượt. */
const MAX_REFUSED_IN_A_ROW = 3;
/** Giữ thấp để chừa phần cho việc khác. Lượt bị từ chối cũng tính, nhưng chỉ trong một lượt chạy. */
const BATCHES_PER_HOUR = 40;
const PASS_EVERY_MS = 3_600_000;
const REFRESH_DAYS = 7;
const NOT_READY_RETRY_MS = 60_000;
/** Chừng này lượt liền không được gì thì báo chủ tài khoản, một lần. */
const STUCK_PASSES = 3;

const text = (value: unknown): string | null => typeof value === "string" && value.trim() !== "" ? value : null;
type Names = Pick<ProfileInfo, "displayName" | "zaloName">;

/** `zaloName` là tên người đó tự đặt; `displayName` là tên chủ tài khoản thấy: tên lưu trong máy hay gợi nhớ, không có thì giống `zaloName`. */
export async function writeProfile(pool: Pick<Pool, "query">, uid: string, profile: Partial<Names>): Promise<void> {
  const zalo = text(profile.zaloName), shown = text(profile.displayName);
  if (zalo === null && shown === null) return; // hồ sơ rỗng: giữ tên đang có
  await pool.query(
    `INSERT INTO people (uid,display_name,zalo_name,contact_name,profile_synced_at,first_seen_at,last_seen_at) VALUES ($1,$2,$2,$3,now(),now(),now())
     ON CONFLICT (uid) DO UPDATE SET display_name=coalesce(EXCLUDED.display_name,people.display_name), zalo_name=coalesce(EXCLUDED.zalo_name,people.zalo_name),
       contact_name=CASE WHEN $4::boolean THEN EXCLUDED.contact_name ELSE people.contact_name END, profile_synced_at=now()`,
    [uid, zalo, shown === zalo ? null : shown, shown !== null],
  );
}

/** Người cần hỏi, trong số lượt còn lại của giờ này. Chưa hỏi lần nào trước; rồi người có chat riêng, người chưa có tên, người ở nhóm còn hoạt động.
 *  `sizes`: cỡ lô của người từng nằm trong lô bị từ chối. `refused`: hỏi riêng vẫn bị từ chối, xếp sau cùng, từng người một, thứ tự ngẫu nhiên. */
async function due(pool: Pick<Pool, "query">, sizes: ReadonlyMap<string, number>, refused: ReadonlySet<string>): Promise<{ lots: string[][]; budget: number }> {
  const asked = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM people WHERE profile_synced_at > now() - interval '1 hour'");
  const budget = BATCHES_PER_HOUR - Math.ceil((asked.rows[0]?.count ?? 0) / BATCH);
  if (budget <= 0) return { lots: [], budget: 0 };
  const found = await pool.query<{ uid: string }>(
    `SELECT p.uid FROM people p
       LEFT JOIN threads d ON d.id = p.uid AND d.type = 'user'
       LEFT JOIN (SELECT m.uid, coalesce(bool_or(t.last_message_at > now() - interval '30 days'), false) AS active
                  FROM members m JOIN threads t ON t.id = m.thread_id WHERE m.left_at IS NULL GROUP BY m.uid) g ON g.uid = p.uid
     WHERE (p.profile_synced_at IS NULL OR p.profile_synced_at < now() - make_interval(days => $1)) AND (d.id IS NOT NULL OR g.uid IS NOT NULL)
     ORDER BY p.uid = ANY($3::text[]), CASE WHEN p.uid = ANY($3::text[]) THEN random() END, p.profile_synced_at IS NOT NULL, d.id IS NULL, p.display_name IS NOT NULL, coalesce(g.active, false) DESC, random() LIMIT $2`,
    [REFRESH_DAYS, budget * BATCH, [...refused]],
  );
  const lots: string[][] = [], open = new Map<number, string[]>();
  for (const { uid } of found.rows) {
    const size = refused.has(uid) ? 1 : sizes.get(uid) ?? BATCH;
    let lot = open.get(size);
    if (!lot) { lot = []; open.set(size, lot); lots.push(lot); }
    lot.push(uid);
    if (lot.length === size) open.delete(size);
  }
  return { lots, budget };
}

export class ProfileSync {
  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly sizes = new Map<string, number>();
  private readonly refused = new Set<string>();
  private stuck = 0;
  /** Lượt gần nhất có ai mới bị từ chối: chỉ còn những người đã biết là bị từ chối thì không phải danh bạ kẹt. */
  private newlyRefused = false;

  constructor(private readonly pool: Pool, private readonly queue: Pick<ZaloRateLimit, "getProfiles">,
    private readonly ready: () => boolean = () => true, private readonly onStuck: () => void = () => undefined) {}

  /** Chạy ngay một lượt, rồi mỗi giờ một lượt. Khởi động lại nhiều lần trong một giờ cũng không vượt số lượt: đếm từ database. */
  start(): void {
    if (this.stopped) return;
    // Mất kết nối hay chờ quét QR thì không hỏi Zalo.
    if (!this.ready()) return this.again(NOT_READY_RETRY_MS);
    void this.pass().then(({ asked, failed }) => failed && asked === 0 && this.newlyRefused, (error: unknown) => {
      logger.warn("profile sync could not use the database", { code: errorCode(error) ?? null });
      return true;
    }).then((nothing) => {
      this.stuck = nothing ? this.stuck + 1 : 0;
      if (this.stuck === STUCK_PASSES && !this.stopped) this.onStuck();
      this.again(PASS_EVERY_MS);
    });
  }

  private again(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.start(), ms);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  /** Một lượt. Zalo từ chối một lô thì hỏi thử vài người trong lô: có người trả lời thì chỉ lô đó hỏng, đi tiếp; không ai trả lời thì dừng, chờ lượt sau. */
  async pass(): Promise<{ asked: number; failed: boolean }> {
    const { lots, budget } = await due(this.pool, this.sizes, this.refused);
    this.newlyRefused = false;
    let asked = 0, named = 0, calls = 0, refusals = 0, inARow = 0, failed = false;
    let why: { name: string | null; code: string | null } = { name: null, code: null };

    /** Hỏi một lần và ghi. `false`: Zalo từ chối, hoặc trả lời rỗng ở chỗ phải có người (chặn ngầm, đổi dạng trả lời). */
    const ask = async (batch: string[], mustName: boolean): Promise<boolean> => {
      calls += 1;
      let profiles: Record<string, Partial<Names>>;
      try {
        profiles = await this.queue.getProfiles(batch);
      } catch (error) {
        why = { name: error instanceof Error ? error.name : null, code: String(errorCode(error) ?? "") || null };
        refusals += 1;
        return false;
      }
      if (this.stopped) return true;
      const wanted = new Set(batch);
      const found = Object.entries(profiles).map(([key, profile]) => [key.replace(/_0$/, ""), profile] as const).filter(([uid]) => wanted.has(uid));
      if (found.length === 0 && mustName) {
        why = { name: "EmptyAnswer", code: null };
        refusals += 1;
        return false;
      }
      for (const [uid, profile] of found) {
        try {
          await writeProfile(this.pool, uid, profile);
          named += 1;
        } catch (error) {
          logger.warn("could not save a profile", { code: errorCode(error) ?? null });
        }
      }
      // Người Zalo không trả lời cũng tính là đã hỏi, để không hỏi lại mỗi giờ.
      await this.pool.query("UPDATE people SET profile_synced_at=now() WHERE uid = ANY($1::text[])", [batch]);
      for (const uid of batch) { this.sizes.delete(uid); this.refused.delete(uid); }
      asked += batch.length;
      return true;
    };

    for (const batch of lots) {
      if (this.stopped || calls >= budget) break;
      // Một người không có hồ sơ là chuyện thường; cả lô không có ai thì đừng coi là đã hỏi.
      if (await ask(batch, batch.length > 1)) { inARow = 0; continue; }
      if (this.stopped) break;
      if (batch.some((uid) => !this.refused.has(uid))) this.newlyRefused = true;
      if (batch.length === 1) {
        this.refused.add(batch[0]!);
        inARow += 1;
        if (inARow < MAX_REFUSED_IN_A_ROW) continue;
        failed = true;
        break;
      }
      let answered: string | undefined, probed = false;
      for (const uid of batch.slice(0, PROBES)) {
        if (this.stopped || calls >= budget) break;
        probed = true;
        if (await ask([uid], true)) { answered = uid; break; }
        this.refused.add(uid);
      }
      if (this.stopped) break;
      if (answered === undefined) { failed = probed; break; }
      inARow = 0;
      const smaller = batch.length > SMALL_BATCH ? SMALL_BATCH : 1;
      for (const uid of batch) if (uid !== answered) this.sizes.set(uid, smaller);
    }
    if (failed) logger.warn("profile sync paused until the next pass", { asked, named, calls, refusals, ...why });
    else if (calls > 0) logger.info("profile sync pass finished", { asked, named, calls, refusals, ...(refusals > 0 ? why : {}) });
    return { asked, failed };
  }
}
