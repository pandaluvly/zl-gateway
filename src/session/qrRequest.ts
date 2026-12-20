import type { Pool } from "pg";

/** Ghi cờ để daemon (đang giữ khoá Zalo) tự chạy đăng nhập QR. */
export async function requestQr(pool: Pool): Promise<void> {
  const updated = await pool.query("UPDATE accounts SET qr_requested_at=now()");
  // Lần đăng nhập đầu chưa có tài khoản nào để cắm cờ.
  if (!updated.rowCount) await pool.query("INSERT INTO accounts (status,qr_requested_at) VALUES ('need_qr',now())");
}

/** Lấy và xoá cờ. Cờ cũ hơn 10 phút (đặt lúc daemon không chạy) bị bỏ qua. */
export async function takeQrRequest(pool: Pool): Promise<boolean> {
  const result = await pool.query<{ fresh: boolean }>(
    `UPDATE accounts AS a SET qr_requested_at=NULL
     FROM (SELECT id,qr_requested_at FROM accounts WHERE qr_requested_at IS NOT NULL FOR UPDATE) AS requested
     WHERE a.id=requested.id
     RETURNING requested.qr_requested_at > now() - interval '10 minutes' AS fresh`,
  );
  return result.rows.some((row) => row.fresh);
}
