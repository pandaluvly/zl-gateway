import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn<(sql: string) => Promise<{ rows: unknown[] }>>(),
  lock: vi.fn<() => Promise<void>>(),
  login: vi.fn<() => Promise<void>>(),
  start: vi.fn(async () => undefined),
  stop: vi.fn(async () => undefined),
  alert: vi.fn(async () => undefined),
  sync: vi.fn<() => Promise<boolean>>(),
  end: vi.fn(async () => undefined),
  take: vi.fn<() => Promise<boolean>>(),
  qrRun: vi.fn<() => Promise<{ status: string; client?: unknown }>>(),
  clients: [] as unknown[],
  config: {} as Record<string, string>,
  startServer: vi.fn<(dependencies: { listenerStatus: () => string }) => Promise<{ close: () => Promise<void> }>>(),
  closeServer: vi.fn(async () => undefined),
}));

vi.mock("./api/server.js", () => ({ startServer: mocks.startServer }));
vi.mock("./api/webhooks.js", () => ({ WebhookDispatcher: class { publish = vi.fn(); stop = vi.fn(); } }));

vi.mock("./db/pool.js", () => ({ createPool: () => ({ query: mocks.query, end: mocks.end }) }));
vi.mock("./db/zaloApiLock.js", () => ({ holdZaloApiLock: mocks.lock }));
vi.mock("./config.js", () => ({ loadConfig: () => ({ DATABASE_URL: "postgres://test", SESSION_ENC_KEY: "", ...mocks.config }) }));
vi.mock("./logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("./zalo/client.js", () => ({
  EnvSessionProvider: class { readonly kind = "file"; },
  RealZaloClient: class {
    constructor(readonly sessions: { kind: string }) { mocks.clients.push(sessions.kind); }
    login = mocks.login;
    getOwnId = () => "me";
  },
}));
vi.mock("./session/dbSessionProvider.js", () => ({ DbSessionProvider: class { readonly kind = "db"; } }));
vi.mock("./session/qrLogin.js", () => ({ QrLogin: class { run = mocks.qrRun; } }));
vi.mock("./session/qrRequest.js", () => ({ takeQrRequest: mocks.take }));
vi.mock("./listener/store.js", () => ({ MessageStore: class {} }));
vi.mock("./listener/supervisor.js", () => ({ ListenerSupervisor: class { start = mocks.start; stop = mocks.stop; } }));
const profiles = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));
vi.mock("./listener/profiles.js", () => ({ ProfileSync: class { start = profiles.start; stop = profiles.stop; } }));
vi.mock("./listener/syncDirectory.js", () => ({ syncDirectory: mocks.sync }));
vi.mock("./notify/telegram.js", () => ({ createNotifier: () => ({ alert: mocks.alert }) }));

const handlers = new Map<string, () => void>();
const rejected = () => Object.assign(new Error("Đăng nhập thất bại"), { name: "ZcaApiError" });
const refused = () => Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
let exit: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  handlers.clear();
  mocks.query.mockResolvedValue({ rows: [{ id: 1 }] });
  mocks.sync.mockResolvedValue(true);
  mocks.take.mockResolvedValue(false);
  mocks.startServer.mockResolvedValue({ close: mocks.closeServer });
  mocks.clients.length = 0;
  for (const key of Object.keys(mocks.config)) delete mocks.config[key];
  vi.spyOn(process, "once").mockImplementation((event, handler) => {
    handlers.set(String(event), handler as () => void);
    return process;
  });
  exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("main", () => {
  it("registers signal handlers before login and exits cleanly if stopped during it", async () => {
    let finishLogin = (): void => undefined;
    mocks.login.mockImplementation(() => {
      expect([...handlers.keys()]).toEqual(["SIGTERM", "SIGINT"]);
      return new Promise<void>((resolve) => { finishLogin = resolve; });
    });
    const main = import("./main.js");
    await vi.waitFor(() => expect(mocks.login).toHaveBeenCalled());

    handlers.get("SIGTERM")?.();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    finishLogin();
    await main;
    expect(mocks.end).toHaveBeenCalledTimes(2); // pool của listener và của API
    expect(mocks.closeServer).toHaveBeenCalledOnce();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("records need_qr, alerts, and stays alive without retrying when the login is rejected", async () => {
    mocks.login.mockRejectedValue(rejected());
    await import("./main.js");
    await vi.advanceTimersByTimeAsync(3_600_000);

    expect(mocks.login).toHaveBeenCalledOnce();
    expect(mocks.query).toHaveBeenCalledWith(expect.stringContaining("status='need_qr'"));
    expect(mocks.alert).toHaveBeenCalledWith("need_qr");
    expect(mocks.start).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    handlers.get("SIGTERM")?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("serves the API while Zalo needs a QR login, and reports need_qr to healthz", async () => {
    mocks.login.mockRejectedValue(rejected());
    await import("./main.js");
    expect(mocks.startServer).toHaveBeenCalledOnce();
    expect(mocks.startServer.mock.calls[0]?.[0].listenerStatus()).toBe("need_qr");
  });

  it("retries the API listen without holding back the listener", async () => {
    mocks.login.mockResolvedValue(undefined);
    mocks.startServer.mockRejectedValueOnce(Object.assign(new Error("in use"), { code: "EADDRINUSE" })).mockResolvedValue({ close: mocks.closeServer });
    await import("./main.js");
    expect(mocks.start).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.startServer).toHaveBeenCalledTimes(2);
    expect(exit).not.toHaveBeenCalled();
  });

  it("still alerts need_qr when the status cannot be recorded", async () => {
    mocks.login.mockRejectedValue(rejected());
    mocks.query.mockImplementation(async (sql) => {
      if (sql.includes("need_qr")) throw refused();
      return { rows: [] };
    });
    await import("./main.js");
    expect(mocks.alert).toHaveBeenCalledWith("need_qr");
    expect(exit).not.toHaveBeenCalled();
  });

  it("does not log in to Zalo before the database answers, retrying with backoff capped at five minutes", async () => {
    mocks.login.mockResolvedValue(undefined);
    mocks.query.mockRejectedValue(refused());
    const main = import("./main.js");
    await vi.waitFor(() => expect(mocks.query).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(1_000_000); // qua các mốc 5s … 160s và vài mốc 300s
    const attempts = mocks.query.mock.calls.length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.query.mock.calls.length).toBe(attempts + 1);
    expect(mocks.lock).not.toHaveBeenCalled();
    expect(mocks.login).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();

    mocks.query.mockResolvedValue({ rows: [{ id: 1 }] });
    await vi.advanceTimersByTimeAsync(300_000);
    await main;
    expect(mocks.login).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledOnce();
  });

  it("takes the Zalo API lock before logging in", async () => {
    mocks.lock.mockReturnValue(new Promise<void>(() => undefined));
    void import("./main.js");
    await vi.waitFor(() => expect(mocks.lock).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mocks.login).not.toHaveBeenCalled();
  });

  it("retries the startup login after a network failure", async () => {
    mocks.login.mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue(undefined);
    const main = import("./main.js");
    await vi.waitFor(() => expect(mocks.login).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(5_000);
    await main;
    expect(mocks.login).toHaveBeenCalledTimes(2);
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("alerts directory_sync_failed and leaves the listener running", async () => {
    mocks.login.mockResolvedValue(undefined);
    mocks.sync.mockRejectedValue(new Error("boom"));
    await import("./main.js");
    await vi.waitFor(() => expect(mocks.alert).toHaveBeenCalledWith("directory_sync_failed"));
    // Nhóm hỏng thì vẫn đồng bộ tên người.
    await vi.waitFor(() => expect(profiles.start).toHaveBeenCalledOnce());
    expect(mocks.start).toHaveBeenCalledOnce();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it("does not wait for the directory sync to finish starting up", async () => {
    mocks.login.mockResolvedValue(undefined);
    mocks.sync.mockReturnValue(new Promise<boolean>(() => undefined));
    await import("./main.js");
    expect(mocks.sync).toHaveBeenCalledOnce();
  });

  it("reads the session from the database unless a credentials file is configured", async () => {
    await import("./main.js");
    expect(mocks.clients).toEqual(["db"]);

    vi.resetModules();
    mocks.clients.length = 0;
    mocks.config.ZALO_CREDENTIALS_FILE = "/tmp/fake.json";
    await import("./main.js");
    expect(mocks.clients).toEqual(["file"]);
  });

  it("never opens a QR flow on its own after need_qr", async () => {
    mocks.login.mockRejectedValue(rejected());
    await import("./main.js");
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mocks.take).toHaveBeenCalledTimes(120);
    expect(mocks.qrRun).not.toHaveBeenCalled();
  });

  it("runs the QR flow when login:qr asks for it and then starts the listener", async () => {
    mocks.login.mockRejectedValue(rejected());
    mocks.take.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(false);
    mocks.qrRun.mockResolvedValue({ status: "ok", client: { getOwnId: () => "me" } });
    await import("./main.js");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.qrRun).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(mocks.qrRun).toHaveBeenCalledExactlyOnceWith({ manual: true });
    expect(mocks.start).toHaveBeenCalledExactlyOnceWith(true);
    expect(mocks.sync).toHaveBeenCalledOnce();
    expect(mocks.stop).not.toHaveBeenCalled();
  });

  it("replaces a running listener after a new QR login, and keeps it when the QR login fails", async () => {
    mocks.login.mockResolvedValue(undefined);
    mocks.take.mockResolvedValue(true);
    mocks.qrRun.mockResolvedValueOnce({ status: "declined" }).mockResolvedValue({ status: "ok", client: { getOwnId: () => "me" } });
    await import("./main.js");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(mocks.start).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.stop).toHaveBeenCalledOnce();
    expect(mocks.start).toHaveBeenCalledTimes(2);
  });

  it("keeps polling when the QR request cannot be read", async () => {
    mocks.login.mockRejectedValue(rejected());
    mocks.take.mockRejectedValue(refused());
    await import("./main.js");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(mocks.take).toHaveBeenCalledTimes(3);
    expect(exit).not.toHaveBeenCalled();
  });

  describe("membership tag rules", () => {
    const membershipCalls = () => mocks.query.mock.calls.filter(([sql]) => String(sql).includes("membership_tag_rules")).length;

    it("applies them every 15 minutes, even while Zalo needs a QR login", async () => {
      mocks.login.mockRejectedValue(rejected());
      await import("./main.js");
      expect(membershipCalls()).toBe(0);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(membershipCalls()).toBe(1);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(membershipCalls()).toBe(2);
    });

    it("skips a run while the previous one has not finished, and survives a failed run", async () => {
      mocks.login.mockRejectedValue(rejected());
      const finish: Array<() => void> = [];
      mocks.query.mockImplementation(async (sql) => {
        if (!sql.includes("membership_tag_rules")) return { rows: [{ id: 1 }] };
        return new Promise((resolve) => { finish.push(() => resolve({ rows: [] })); });
      });
      await import("./main.js");
      await vi.advanceTimersByTimeAsync(45 * 60_000);
      expect(membershipCalls()).toBe(1);
      finish[0]?.();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(membershipCalls()).toBe(2);
      mocks.query.mockImplementation(async (sql) => {
        if (sql.includes("membership_tag_rules")) throw refused();
        return { rows: [{ id: 1 }] };
      });
      finish[1]?.();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(membershipCalls()).toBe(4);
      expect(exit).not.toHaveBeenCalled();
    });

    it("applies them after a directory sync that ran, but not after one that was skipped", async () => {
      mocks.login.mockResolvedValue(undefined);
      await import("./main.js");
      await vi.advanceTimersByTimeAsync(0);
      expect(membershipCalls()).toBe(1);

      vi.resetModules();
      mocks.sync.mockResolvedValue(false);
      mocks.query.mockClear();
      await import("./main.js");
      await vi.advanceTimersByTimeAsync(0);
      expect(membershipCalls()).toBe(0);
    });

    it("does not alert a failed directory sync when only the membership rules fail", async () => {
      mocks.login.mockResolvedValue(undefined);
      mocks.query.mockImplementation(async (sql) => {
        if (sql.includes("membership_tag_rules")) throw refused();
        return { rows: [{ id: 1 }] };
      });
      await import("./main.js");
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.alert).not.toHaveBeenCalled();
    });
  });
});
