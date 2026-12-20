import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const zalo = vi.hoisted(() => ({ login: vi.fn(), loginQR: vi.fn() }));
vi.mock("zca-js", () => ({ Zalo: class { login = zalo.login; loginQR = zalo.loginQR; } }));

import { logger } from "../logger.js";
import { TelegramNotifier } from "../notify/telegram.js";
import { RealZaloClient } from "../zalo/client.js";
import { isLoginRejected, SessionStoreError, SessionUnavailableError } from "../zalo/loginError.js";
import { LoginThrottle } from "../zalo/loginThrottle.js";
import { LoginQRCallbackEventType, type LoginQRCallback } from "../zalo/zcaTypes.js";
import { encryptSession, type EncryptedSession } from "./crypto.js";
import { DbSessionProvider } from "./dbSessionProvider.js";
import { QrLogin } from "./qrLogin.js";

const COOKIE = "FAKE-COOKIE-VALUE-9f3a";
const IMEI = "FAKE-IMEI-VALUE-71bc";
const TOKEN = "123456:FAKE-BOT-TOKEN";
const credentials = { imei: IMEI, cookie: [{ key: "zpw_sek", value: COOKIE }], userAgent: "FAKE-UA" };
const key = randomBytes(32);

/** Pool giả giữ đúng một dòng phiên, ghi lại mọi tham số được gửi xuống DB. */
function memoryPool() {
  const params: unknown[] = [];
  let row: EncryptedSession | undefined;
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    params.push(...values);
    if (sql.includes("INSERT INTO accounts")) {
      row = { session_ciphertext: values[1] as Buffer, session_iv: values[2] as Buffer, session_tag: values[3] as Buffer };
      return { rows: [{ id: 1 }] };
    }
    if (sql.startsWith("SELECT session_ciphertext")) return { rows: row ? [row] : [] };
    return { rows: [] };
  });
  return { pool: { query } as never, query, params, corrupt: () => { row = encryptSession(credentials, randomBytes(32)); } };
}

afterEach(() => vi.restoreAllMocks());

describe("DbSessionProvider", () => {
  it("stores only ciphertext and reads the same session back", async () => {
    const db = memoryPool();
    const sessions = new DbSessionProvider(db.pool, key);
    await expect(sessions.load()).resolves.toBeNull();
    await expect(sessions.save(credentials, "uid-1")).resolves.toBe(1);
    const sent = db.params.map((value) => Buffer.isBuffer(value) ? value.toString("latin1") : String(value)).join("\n");
    expect(sent).not.toContain(COOKIE);
    expect(sent).not.toContain(IMEI);
    await expect(sessions.load()).resolves.toEqual(credentials);
  });

  it("does not offer a session that is already marked need_qr", async () => {
    const db = memoryPool();
    await new DbSessionProvider(db.pool, key).load();
    expect(db.query.mock.calls[0]?.[0]).toContain("status<>'need_qr'");
  });

  it("reports a missing session as unavailable", async () => {
    await expect(new DbSessionProvider(memoryPool().pool, key).getCredentials()).rejects.toBeInstanceOf(SessionUnavailableError);
  });

  it("keeps a database failure retryable instead of turning it into need_qr", async () => {
    const pool = { query: async () => { throw Object.assign(new Error("down"), { code: "ECONNREFUSED" }); } };
    const client = new RealZaloClient(new DbSessionProvider(pool as never, key), new LoginThrottle(0));
    const error = await client.login().then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(SessionStoreError);
    expect(isLoginRejected(error)).toBe(false);
  });

  it("never lets the session or the bot token reach the logger across the whole flow", async () => {
    const logged: unknown[] = [];
    for (const level of ["debug", "info", "warn", "error"] as const) {
      vi.spyOn(logger, level).mockImplementation((...args) => { logged.push(args); });
    }
    const printed = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    for (const spy of printed) spy.mockImplementation(() => undefined);

    const leaky = () => new Error(`response: ${COOKIE} ${IMEI} https://api.telegram.org/bot${TOKEN}`);
    const request = vi.fn(async () => { throw leaky(); });
    const notifier = new TelegramNotifier(TOKEN, "42", request as never, async () => undefined);
    const db = memoryPool();
    const sessions = new DbSessionProvider(db.pool, key);
    zalo.loginQR.mockImplementation(async (_options: unknown, callback: LoginQRCallback) => {
      callback({ type: LoginQRCallbackEventType.QRCodeGenerated, data: { code: "c", image: "aGk=", token: "t", options: { enabledCheckOCR: false, enabledMultiLayer: false } }, actions: { saveToFile: async () => undefined, retry: () => undefined, abort: () => undefined } });
      callback({ type: LoginQRCallbackEventType.GotLoginInfo, data: credentials as never, actions: null });
      return { getOwnId: () => "uid-1", listener: { on: () => undefined, off: () => undefined } };
    });
    zalo.login.mockRejectedValue(leaky());
    const qrLogin = new QrLogin(() => new RealZaloClient(sessions, new LoginThrottle(0)), sessions, notifier);

    await expect(qrLogin.run({ manual: true })).resolves.toMatchObject({ status: "ok" });
    // Đăng nhập lại bằng phiên đã lưu, Zalo trả lỗi có chép phiên.
    await expect(new RealZaloClient(sessions, new LoginThrottle(0)).login()).rejects.toThrow();
    expect(zalo.login).toHaveBeenCalledWith(credentials);
    // Ghi phiên hỏng giữa chừng, DB chép tham số vào message.
    db.query.mockRejectedValueOnce(leaky());
    await expect(qrLogin.run({ manual: true })).resolves.toEqual({ status: "failed" });
    db.corrupt();
    await expect(sessions.load()).rejects.toThrow("could not decrypt");

    expect(logged.length).toBeGreaterThan(0);
    const everything = JSON.stringify([logged, ...printed.map((spy) => spy.mock.calls)], (_key, value: unknown) =>
      value instanceof Error ? { message: value.message, stack: value.stack } : value);
    expect(everything).not.toContain(COOKIE);
    expect(everything).not.toContain(IMEI);
    expect(everything).not.toContain("FAKE-BOT-TOKEN");
  });
});
