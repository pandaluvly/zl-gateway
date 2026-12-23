import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  tryLock: vi.fn<() => Promise<(() => Promise<void>) | null>>(),
  release: vi.fn(async () => undefined),
  login: vi.fn<() => Promise<void>>(),
  sync: vi.fn(async () => true),
  end: vi.fn(async () => undefined),
  requestQr: vi.fn(async () => undefined),
  qrRun: vi.fn<() => Promise<{ status: string }>>(),
  notifier: { deliversQr: true },
}));

vi.mock("./db/pool.js", () => ({ createPool: () => ({ query: async () => ({ rows: [{ id: 1 }] }), end: mocks.end }) }));
vi.mock("./db/zaloApiLock.js", () => ({ tryZaloApiLock: mocks.tryLock }));
vi.mock("./config.js", () => ({ loadConfig: () => ({ DATABASE_URL: "postgres://test", SESSION_ENC_KEY: "" }) }));
vi.mock("./notify/telegram.js", () => ({ createNotifier: () => mocks.notifier }));
vi.mock("./session/dbSessionProvider.js", () => ({ DbSessionProvider: class {} }));
vi.mock("./session/qrLogin.js", () => ({ QrLogin: class { run = mocks.qrRun; } }));
vi.mock("./session/qrRequest.js", () => ({ requestQr: mocks.requestQr }));
vi.mock("./zalo/client.js", () => ({ EnvSessionProvider: class {}, RealZaloClient: class { login = mocks.login; getOwnId = () => "me"; } }));
vi.mock("./listener/syncDirectory.js", () => ({ syncDirectory: mocks.sync }));

const argv = process.argv;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  process.argv = ["node", "cli.js", "sync:directory", "--force"];
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe("cli sync:directory", () => {
  it("refuses to run, even with --force, while the daemon holds the lock", async () => {
    mocks.tryLock.mockResolvedValue(null);
    const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await import("./cli.js");
    expect(printed).toHaveBeenCalledWith("daemon đang chạy, dùng --force sau khi dừng daemon");
    expect(process.exitCode).toBe(1);
    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it("syncs under the lock and then releases it and the pool", async () => {
    mocks.tryLock.mockResolvedValue(mocks.release);
    await import("./cli.js");
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it("ends the pool when the login fails", async () => {
    mocks.tryLock.mockResolvedValue(mocks.release);
    mocks.login.mockRejectedValueOnce(new Error("boom"));
    await expect(import("./cli.js")).rejects.toThrow("boom");
    expect(mocks.release).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
  });
});

describe("cli login:qr", () => {
  beforeEach(() => {
    process.argv = ["node", "cli.js", "login:qr"];
    mocks.notifier.deliversQr = true;
  });

  it("only leaves a request for the daemon when the daemon holds the lock, and exits 0", async () => {
    mocks.tryLock.mockResolvedValue(null);
    const printed = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await import("./cli.js");
    expect(mocks.requestQr).toHaveBeenCalledOnce();
    expect(printed).toHaveBeenCalledWith("daemon sẽ gửi QR qua Telegram trong ~30 giây");
    expect(process.exitCode).toBeUndefined();
    expect(mocks.qrRun).not.toHaveBeenCalled();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it("runs the QR flow itself under the lock when no daemon is running", async () => {
    mocks.tryLock.mockResolvedValue(mocks.release);
    mocks.qrRun.mockResolvedValue({ status: "ok" });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await import("./cli.js");
    expect(mocks.qrRun).toHaveBeenCalledExactlyOnceWith({ manual: true });
    expect(mocks.requestQr).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
    expect(mocks.release).toHaveBeenCalledOnce();
    expect(mocks.end).toHaveBeenCalledOnce();
  });

  it("exits 1 when the QR flow does not succeed", async () => {
    mocks.tryLock.mockResolvedValue(mocks.release);
    mocks.qrRun.mockResolvedValue({ status: "expired" });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await import("./cli.js");
    expect(printed).toHaveBeenCalledWith("đăng nhập QR không thành công (expired)");
    expect(process.exitCode).toBe(1);
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("shows the QR on screen without Telegram, and never hands a terminal request to a running daemon", async () => {
    mocks.notifier.deliversQr = false;
    process.argv = ["node", "cli.js", "login:qr", "--terminal"];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.tryLock.mockResolvedValue(mocks.release);
    mocks.qrRun.mockResolvedValue({ status: "ok" });
    await import("./cli.js");
    expect(mocks.qrRun).toHaveBeenCalledOnce();
    expect(process.exitCode).toBeUndefined();

    vi.resetModules();
    mocks.tryLock.mockResolvedValue(null);
    await import("./cli.js");
    expect(mocks.qrRun).toHaveBeenCalledOnce();
    expect(mocks.requestQr).not.toHaveBeenCalled();
    expect(printed).toHaveBeenCalledWith(expect.stringContaining("docker compose stop gateway"));
    expect(process.exitCode).toBe(1);
  });

  it("refuses without Telegram, before touching the lock", async () => {
    mocks.notifier.deliversQr = false;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await import("./cli.js");
    expect(process.exitCode).toBe(1);
    expect(mocks.tryLock).not.toHaveBeenCalled();
    expect(mocks.requestQr).not.toHaveBeenCalled();
  });
});
