import type { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";
import type { SessionProvider } from "../zalo/client.js";
import { SessionStoreError, SessionUnavailableError } from "../zalo/loginError.js";
import { decryptSession, encryptSession, type EncryptedSession } from "./crypto.js";

/** Phiên Zalo. Không bao giờ đưa đối tượng này (hay từng trường của nó) vào logger. */
export type ZaloCredentials = { imei: string; cookie: unknown; userAgent: string; language?: string };

export class DbSessionProvider implements SessionProvider {
  constructor(private readonly pool: Pool, private readonly key: Buffer) {}

  /** null khi chưa có phiên, hoặc phiên đã bị đánh dấu need_qr (không đăng nhập thử lại bằng phiên chết). */
  async load(): Promise<ZaloCredentials | null> {
    let row: EncryptedSession | undefined;
    try {
      const result = await this.pool.query<EncryptedSession>(
        "SELECT session_ciphertext,session_iv,session_tag FROM accounts WHERE session_ciphertext IS NOT NULL AND status<>'need_qr' ORDER BY updated_at DESC LIMIT 1",
      );
      row = result.rows[0];
    } catch (error) {
      // Lỗi DB không phải là mất phiên: phải thử lại, không được chuyển sang need_qr.
      throw new SessionStoreError(errorCode(error));
    }
    if (!row) return null;
    try {
      return decryptSession(row, this.key) as ZaloCredentials;
    } catch (error) {
      logger.error("stored Zalo login cannot be decrypted; check SESSION_ENC_KEY");
      throw error;
    }
  }

  async getCredentials(): Promise<ZaloCredentials> {
    const credentials = await this.load();
    if (!credentials) throw new SessionUnavailableError();
    return credentials;
  }

  /** Ghi phiên mới cho tài khoản `zaloUid` và đặt status 'active'. Trả id tài khoản. */
  async save(credentials: ZaloCredentials, zaloUid: string): Promise<number> {
    const encrypted = encryptSession(credentials, this.key);
    // v1 chỉ chạy một tài khoản: một câu lệnh vừa ghi phiên mới vừa bỏ phiên của tài khoản khác.
    const result = await this.pool.query<{ id: number }>(
      `WITH others AS (
         UPDATE accounts SET session_ciphertext=NULL,session_iv=NULL,session_tag=NULL,status='need_qr',updated_at=now()
         WHERE zalo_uid<>$1 AND session_ciphertext IS NOT NULL
       )
       INSERT INTO accounts (zalo_uid,session_ciphertext,session_iv,session_tag,status)
       VALUES ($1,$2,$3,$4,'active')
       ON CONFLICT (zalo_uid) DO UPDATE SET session_ciphertext=EXCLUDED.session_ciphertext,session_iv=EXCLUDED.session_iv,
         session_tag=EXCLUDED.session_tag,status='active',updated_at=now()
       RETURNING id`,
      [zaloUid, encrypted.session_ciphertext, encrypted.session_iv, encrypted.session_tag],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("Could not store the Zalo login");
    // Dòng tạm do `login:qr` tạo khi chưa có tài khoản nào.
    await this.pool.query("DELETE FROM accounts WHERE zalo_uid IS NULL");
    return id;
  }
}
