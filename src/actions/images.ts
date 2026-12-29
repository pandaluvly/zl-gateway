// Ảnh kèm thao tác `profile.avatar`, `group.avatar` (spec 2026-12-29 đổi ảnh, thẻ ngân hàng): app tải lên nháp, chủ tài khoản thấy ảnh trên Telegram
// rồi mới đồng ý. Băm nằm trong `target` nên đổi ảnh sau khi hỏi thì không chạy.
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { checkFile } from "../api/fileTypes.js";
import type { ZaloImage } from "../zalo/client.js";
import { PlanError, record } from "./plan.js";

export const IMAGE_ACTIONS = ["profile.avatar", "group.avatar"] as const;
export const isImageAction = (action: string): boolean => (IMAGE_ACTIONS as readonly string[]).includes(action);

/** zca-js luôn khai ảnh là JPEG, nên chỉ nhận JPEG. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MIN_SIDE = 100;
/** Telegram không nhận ảnh có tổng hai cạnh quá 10.000. */
const MAX_SIDE = 5000;
/** Dài quá thì Zalo cắt mất phần lớn, chủ tài khoản không đoán được còn lại gì. */
const MAX_RATIO = 2;

export type ImageRef = { sha256: string; width: number; height: number };
export type ActionImage = ImageRef & Readonly<{ data: Buffer }>;

const hash = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
export const refOf = ({ sha256, width, height }: ImageRef): ImageRef => ({ sha256, width, height });
export const sameImage = (stored: unknown, current: ImageRef | null | undefined): boolean => (record(stored).sha256 ?? null) === (current?.sha256 ?? null);
export const toZalo = ({ data, width, height }: ActionImage): ZaloImage => ({ data, width, height });

/** Câu mô tả trong tin xác nhận; ảnh nằm ở tin ngay trên. */
export const describeImage = (image: ImageRef | null | undefined): string => {
  if (!image) throw new Error("the image is missing");
  return `Ảnh mới: ở tin ngay phía trên, ${image.width} × ${image.height}. Zalo có thể cắt bớt cho vừa khung.`;
};

/** Ném PlanError kèm lý do khi ảnh không dùng được. */
export function checkImage(data: Buffer): ActionImage {
  const bad = (message: string) => new PlanError("invalid_params", message);
  let size: { width: number | null; height: number | null };
  try {
    size = checkFile("a.jpg", "image/jpeg", data);
  } catch {
    throw bad("The image must be a JPEG");
  }
  const { width, height } = size;
  if (!width || !height) throw bad("The image must be a JPEG");
  if (Math.min(width, height) < MIN_SIDE || Math.max(width, height) > MAX_SIDE) throw bad(`Each side of the image must be ${MIN_SIDE} to ${MAX_SIDE} pixels`);
  if (Math.max(width, height) > MAX_RATIO * Math.min(width, height)) throw bad(`The long side of the image must be at most ${MAX_RATIO} times the short side`);
  return { sha256: hash(data), width, height, data };
}

/** Cất ảnh và ghi băm vào `target`, chỉ khi còn là nháp. Cùng một giao dịch với khoá dòng: không chen được vào giữa lúc đang xin. False: không còn là nháp. */
export async function saveImage(pool: Pool, actionId: string, image: ActionImage): Promise<boolean> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const draft = await db.query("UPDATE zalo_actions SET target = jsonb_set(target, '{image}', $2::jsonb) WHERE id = $1 AND status = 'draft' RETURNING id", [actionId, JSON.stringify(refOf(image))]);
    if (draft.rows.length > 0) {
      await db.query(`INSERT INTO action_files (action_id, sha256, width, height, data) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (action_id) DO UPDATE SET sha256 = EXCLUDED.sha256, width = EXCLUDED.width, height = EXCLUDED.height, data = EXCLUDED.data, created_at = now()`,
      [actionId, image.sha256, image.width, image.height, image.data]);
    }
    await db.query("COMMIT");
    return draft.rows.length > 0;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

/** null: chưa có ảnh, hoặc byte không còn khớp băm. */
export async function loadImage(pool: Pool, actionId: string): Promise<ActionImage | null> {
  const row = (await pool.query<ActionImage>("SELECT sha256, width, height, data FROM action_files WHERE action_id = $1", [actionId])).rows[0];
  return row && hash(row.data) === row.sha256 ? row : null;
}

/** Ảnh của việc đã ngã ngũ (sau 1 ngày) và của nháp bỏ quên 30 ngày. */
export async function clearImages(pool: Pool): Promise<void> {
  await pool.query(`DELETE FROM action_files f USING zalo_actions a WHERE a.id = f.action_id
    AND ((a.status IN ('done', 'failed', 'rejected') AND coalesce(a.done_at, f.created_at) < now() - interval '1 day') OR (a.status = 'draft' AND f.created_at < now() - interval '30 days'))`);
}
