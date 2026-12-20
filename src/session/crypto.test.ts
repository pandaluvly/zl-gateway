import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSession, encryptSession, SessionCryptoError, type EncryptedSession } from "./crypto.js";

const key = randomBytes(32);
const session = { imei: "fake-imei-123", cookie: [{ key: "zpw_sek", value: "fake-cookie-456" }], userAgent: "UA" };

const flipped = (row: EncryptedSession, field: keyof EncryptedSession): EncryptedSession => {
  const copy = Buffer.from(row[field]);
  copy[0] = copy[0]! ^ 1;
  return { ...row, [field]: copy };
};

const failure = (run: () => unknown): Error => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
};

describe("session encryption", () => {
  it("round-trips without leaving plaintext in the ciphertext", () => {
    const row = encryptSession(session, key);
    expect(row.session_iv).toHaveLength(12);
    expect(row.session_tag).toHaveLength(16);
    expect(row.session_ciphertext.toString("latin1")).not.toContain("fake-");
    expect(decryptSession(row, key)).toEqual(session);
  });

  it("uses a new IV every time", () => {
    const first = encryptSession(session, key);
    const second = encryptSession(session, key);
    expect(first.session_iv.equals(second.session_iv)).toBe(false);
    expect(first.session_ciphertext.equals(second.session_ciphertext)).toBe(false);
  });

  it.each(["session_ciphertext", "session_iv", "session_tag"] as const)("rejects one changed byte in %s", (field) => {
    const row = flipped(encryptSession(session, key), field);
    const error = failure(() => decryptSession(row, key));
    expect(error).toBeInstanceOf(SessionCryptoError);
    expect(error.message).toBe("could not decrypt the Zalo session");
    expect(error.cause).toBeUndefined();
  });

  it("rejects a truncated authentication tag", () => {
    const row = encryptSession(session, key);
    expect(() => decryptSession({ ...row, session_tag: row.session_tag.subarray(0, 4) }, key)).toThrow(SessionCryptoError);
  });

  it("rejects another key", () => {
    expect(() => decryptSession(encryptSession(session, key), randomBytes(32))).toThrow(SessionCryptoError);
  });
});
