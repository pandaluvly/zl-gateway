import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type EncryptedSession = {
  session_ciphertext: Buffer;
  session_iv: Buffer;
  session_tag: Buffer;
};

/** Không kèm lỗi gốc: JSON.parse chép cả đoạn bản rõ vào message. */
export class SessionCryptoError extends Error {
  constructor(operation: "encrypt" | "decrypt") {
    super(`could not ${operation} the Zalo session`);
    this.name = "SessionCryptoError";
  }
}

export function encryptSession(session: object, key: Buffer): EncryptedSession {
  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(session), "utf8"), cipher.final()]);
    return { session_ciphertext: ciphertext, session_iv: iv, session_tag: cipher.getAuthTag() };
  } catch {
    throw new SessionCryptoError("encrypt");
  }
}

export function decryptSession(row: EncryptedSession, key: Buffer): unknown {
  try {
    // authTagLength: không có nó, Node chấp nhận cả tag bị cắt ngắn.
    const decipher = createDecipheriv(ALGORITHM, key, row.session_iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(row.session_tag);
    const plaintext = Buffer.concat([decipher.update(row.session_ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString("utf8")) as unknown;
  } catch {
    throw new SessionCryptoError("decrypt");
  }
}
