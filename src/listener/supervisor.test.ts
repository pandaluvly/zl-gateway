import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { groupEventFixture, messageFixture, undoFixture } from "../test/zcaFixtures.js";
import { FakeZaloClient } from "../zalo/client.js";
import { MessageStore } from "./store.js";
import { ListenerSupervisor } from "./supervisor.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const connectionError = () => Object.assign(new Error("connection reset"), { code: "ECONNRESET" });

async function setup(saveMessage = vi.fn(async (): Promise<void> => undefined)) {
  vi.useFakeTimers();
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const client = new FakeZaloClient();
  const store = { markMissed: vi.fn(async () => null), saveMessage, saveUndo: vi.fn(async () => undefined), saveGroupEvent: vi.fn(async () => undefined), flush: vi.fn(async () => undefined) };
  const pool = { query: vi.fn(async () => ({ rows: [] })) };
  const alert = vi.fn(async () => undefined);
  const supervisor = new ListenerSupervisor(client, store as never, pool as never, 1, { alert });
  await supervisor.start(true);
  const emit = async (event: "message" | "undo" | "group_event", data: unknown) => {
    client.emit(event, data);
    await vi.advanceTimersByTimeAsync(0);
  };
  const closeThreeTimes = async () => {
    client.emit("closed", 3000);
    await vi.advanceTimersByTimeAsync(5_000);
    client.emit("closed", 3000);
    await vi.advanceTimersByTimeAsync(10_000);
    client.emit("closed", 3000);
    await vi.advanceTimersByTimeAsync(0);
  };
  return { client, store, pool, alert, supervisor, logged, emit, closeThreeTimes };
}

describe("ListenerSupervisor", () => {
  const starts = (client: FakeZaloClient) => client.calls.filter((call) => call === "start").length;

  const pendingStart = async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const client = new FakeZaloClient();
    client.autoConnect = false;
    const query = vi.fn(async () => ({ rows: [] }));
    const supervisor = new ListenerSupervisor(client, { markMissed: vi.fn(async () => null), flush: vi.fn() } as never, { query } as never, 1, { alert: vi.fn(async () => undefined) });
    let started = false;
    void supervisor.start(true).then(() => { started = true; });
    await vi.advanceTimersByTimeAsync(0);
    return { client, query, info, supervisor, started: () => started };
  };

  it("is connected only after the connected event", async () => {
    const context = await pendingStart();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(context.supervisor.status).toBe("reconnecting");
    expect(context.query).not.toHaveBeenCalled();
    expect(context.info).not.toHaveBeenCalled();

    context.client.emit("connected");
    await vi.advanceTimersByTimeAsync(0);
    expect(context.supervisor.status).toBe("connected");
    expect(context.query).toHaveBeenCalledWith(expect.stringContaining("last_connected_at=now()"), [1]);
    expect(context.info).toHaveBeenCalledWith("Zalo listener connected", { attempt: 0 });
    expect(context.started()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(context.client.calls).toEqual(["start"]);
  });

  it("stops and reconnects when connected does not arrive within thirty seconds", async () => {
    const context = await pendingStart();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(context.client.calls).toEqual(["start", "stop"]);
    expect(context.supervisor.status).toBe("reconnecting");
    expect(context.query).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(context.client.calls).toEqual(["start", "stop", "stop", "login", "start"]);
    context.client.emit("connected");
    await vi.advanceTimersByTimeAsync(0);
    expect(context.supervisor.status).toBe("connected");
    expect(context.info).toHaveBeenCalledExactlyOnceWith("Zalo listener connected", { attempt: 1 });
  });

  it("drops the pending wait when the socket closes before opening", async () => {
    const context = await pendingStart();
    context.client.emit("closed", 1006);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(context.client.calls).toEqual(["start", "stop", "login", "start"]);
    // Hạn 30s của lượt đầu không được dừng lượt thứ hai.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(context.client.calls).toHaveLength(4);
  });

  it("does not leave the open timer behind on stop", async () => {
    const context = await pendingStart();
    await context.supervisor.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(context.started()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("alerts unstable_connection once an hour after five short connections in thirty minutes, without stopping", async () => {
    const context = await setup();
    const closeAfterThreeMinutes = async () => {
      await vi.advanceTimersByTimeAsync(180_000);
      context.client.emit("closed", 1000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(context.supervisor.status).toBe("connected");
    };
    for (let i = 0; i < 4; i += 1) await closeAfterThreeMinutes();
    expect(context.alert).not.toHaveBeenCalled();
    await closeAfterThreeMinutes();
    expect(context.alert).toHaveBeenCalledExactlyOnceWith("unstable_connection", "có thể có phiên Zalo web/listener khác đang chạy");

    // Lần đóng đầu sau cảnh báo vẫn đang chờ nối lại, không dừng.
    await vi.advanceTimersByTimeAsync(180_000);
    context.client.emit("closed", 1000);
    expect(context.supervisor.status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(5_000);
    // Mỗi vòng 185s: cảnh báo ở lần đóng thứ 5, lần thứ 24 mới cách 58 phút, lần 25 cách 61 phút.
    for (let i = 0; i < 18; i += 1) await closeAfterThreeMinutes();
    expect(context.alert).toHaveBeenCalledTimes(1);
    await closeAfterThreeMinutes();
    expect(context.alert).toHaveBeenCalledTimes(2);
  });

  it("does not count connections that lasted five minutes", async () => {
    const context = await setup();
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(300_000);
      context.client.emit("closed", 1000);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(context.alert).not.toHaveBeenCalled();
  });

  it("only logs name and code for a listener error, without reconnecting or opening a second socket", async () => {
    const context = await setup();
    const callsBefore = [...context.client.calls];
    context.client.emit("error", new SyntaxError('Unexpected token in "bí mật"'));
    context.client.emit("error", { type: "error", message: "bí mật", error: Object.assign(new Error("bí mật"), { code: "ECONNRESET" }) });
    await vi.advanceTimersByTimeAsync(600_000);

    expect(context.client.calls).toEqual(callsBefore);
    expect(context.supervisor.status).toBe("connected");
    const lines = context.logged.mock.calls.map(([line]) => String(line));
    expect(lines.join("\n")).not.toContain("bí mật");
    expect(JSON.parse(lines[0]!)).toMatchObject({ name: "SyntaxError", code: null });
    expect(JSON.parse(lines[1]!)).toMatchObject({ name: "Error", code: "ECONNRESET" });
  });

  it("coalesces error and closed from the same disconnect into one reconnect", async () => {
    const context = await setup();
    context.client.emit("error", new Error("network"));
    context.client.emit("closed", 1006, "network");
    context.client.emit("closed", 1006, "network");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(starts(context.client)).toBe(2);
    expect(context.client.calls).toEqual(["start", "stop", "login", "start"]);
  });

  it.each([3000, 3003])("stops and alerts after being kicked (%s) three times in ten minutes", async (code) => {
    const context = await setup();
    context.client.emit("closed", code);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(starts(context.client)).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts(context.client)).toBe(2);
    context.client.emit("closed", code);
    await vi.advanceTimersByTimeAsync(10_000);
    context.client.emit("closed", code);
    await vi.advanceTimersByTimeAsync(3_600_000);

    expect(context.supervisor.status).toBe("stopped");
    expect(starts(context.client)).toBe(3);
    expect(context.alert).toHaveBeenCalledTimes(1);
    expect(context.alert).toHaveBeenCalledWith("kicked_repeatedly", expect.any(String));
    expect(context.pool.query).toHaveBeenCalledWith(expect.stringContaining("UPDATE accounts SET status=$2"), [1, "stopped"]);
  });

  it("does not count kicks older than ten minutes", async () => {
    const context = await setup();
    for (let i = 0; i < 4; i += 1) {
      context.client.emit("closed", 3000);
      await vi.advanceTimersByTimeAsync(600_000);
    }
    expect(context.supervisor.status).toBe("connected");
    expect(context.alert).not.toHaveBeenCalled();
  });

  it("keeps reconnecting through ten network closes with backoff capped at five minutes", async () => {
    const context = await setup();
    const waits = [5, 10, 20, 40, 80, 160, 300, 300, 300, 300].map((seconds) => seconds * 1000);
    for (const [index, wait] of waits.entries()) {
      context.client.emit("closed", 1006);
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(starts(context.client)).toBe(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(starts(context.client)).toBe(index + 2);
    }
    expect(context.supervisor.status).toBe("connected");
    expect(context.alert).toHaveBeenCalledExactlyOnceWith("unstable_connection", expect.any(String));

    // Giữ được kết nối đủ lâu thì quay về 5s.
    await vi.advanceTimersByTimeAsync(60_000);
    context.client.emit("closed", 1006);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(starts(context.client)).toBe(12);
  });

  it("goes to need_qr and never logs in again when the login is rejected", async () => {
    const context = await setup();
    const login = vi.spyOn(context.client, "login").mockRejectedValue(Object.assign(new Error("Đăng nhập thất bại"), { name: "ZcaApiError" }));
    context.client.emit("closed", 1006);
    await vi.advanceTimersByTimeAsync(5_000);
    context.client.emit("closed", 1006);
    await vi.advanceTimersByTimeAsync(3_600_000);

    expect(login).toHaveBeenCalledOnce();
    expect(context.supervisor.status).toBe("need_qr");
    expect(context.alert).toHaveBeenCalledTimes(1);
    expect(context.alert).toHaveBeenCalledWith("need_qr", undefined);
    expect(context.pool.query).toHaveBeenCalledWith(expect.stringContaining("UPDATE accounts SET status=$2"), [1, "need_qr"]);
  });

  it.each([
    new TypeError("fetch failed"),
    Object.assign(new Error("Failed to fetch login info: Bad Gateway"), { name: "ZcaApiError" }),
  ])("retries the login after a network or server failure (%s)", async (failure) => {
    const context = await setup();
    const login = vi.spyOn(context.client, "login").mockRejectedValueOnce(failure);
    context.client.emit("closed", 1006);
    await vi.advanceTimersByTimeAsync(5_000 + 10_000);
    expect(login).toHaveBeenCalledTimes(2);
    expect(context.supervisor.status).toBe("connected");
  });

  it("stops the listener it just opened when connect fails after start", async () => {
    const context = await setup();
    context.pool.query.mockRejectedValueOnce(connectionError());
    context.client.emit("closed", 1006);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(context.client.calls).toEqual(["start", "stop", "login", "start", "stop"]);
    expect(context.supervisor.status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(context.client.calls.slice(5)).toEqual(["stop", "login", "start"]);
    expect(context.supervisor.status).toBe("connected");
  });

  it("does not reject start() when the first connect fails after start", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = new FakeZaloClient();
    const query = vi.fn(async () => ({ rows: [] })).mockRejectedValueOnce(connectionError());
    const supervisor = new ListenerSupervisor(client, {} as never, { query } as never, 1, { alert: vi.fn(async () => undefined) });
    await supervisor.start(true);
    expect(client.calls).toEqual(["start", "stop"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.calls).toEqual(["start", "stop", "stop", "login", "start"]);
  });

  it("drops a 23505 data error without buffering or changing status", async () => {
    vi.useFakeTimers();
    const client = new FakeZaloClient();
    const error = Object.assign(new Error("duplicate key"), { code: "23505" });
    const store = { saveMessage: vi.fn().mockRejectedValue(error), saveUndo: vi.fn(), saveGroupEvent: vi.fn(), flush: vi.fn() };
    const supervisor = new ListenerSupervisor(client, store as never, { query: vi.fn(async () => ({ rows: [] })) } as never, 1, { alert: vi.fn(async () => undefined) });
    await supervisor.start(true);

    client.emit("message", messageFixture());
    await Promise.resolve();
    await Promise.resolve();
    expect(supervisor.status).toBe("connected");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(store.saveMessage).toHaveBeenCalledOnce();
  });

  it("drains a connection-error buffer after fifteen seconds without a new message", async () => {
    vi.useFakeTimers();
    const client = new FakeZaloClient();
    const error = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    const store = { markMissed: vi.fn(async () => null), saveMessage: vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined), saveUndo: vi.fn(), saveGroupEvent: vi.fn(), flush: vi.fn() };
    const supervisor = new ListenerSupervisor(client, store as never, { query: vi.fn(async () => ({ rows: [] })) } as never, 1, { alert: vi.fn(async () => undefined) });
    await supervisor.start(true);

    client.emit("message", messageFixture());
    await Promise.resolve();
    await Promise.resolve();
    expect(supervisor.status).toBe("db_down");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(store.saveMessage).toHaveBeenCalledTimes(2);
    expect(supervisor.status).toBe("connected");
  });

  it("persists an undo for an unseen thread without leaving it in the buffer", async () => {
    vi.useFakeTimers();
    const client = new FakeZaloClient();
    const threads = new Set<string>();
    let eventWrites = 0;
    const pool = { query: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.startsWith("INSERT INTO threads")) threads.add(String(values?.[0]));
      if (sql.startsWith("INSERT INTO events")) {
        eventWrites += 1;
        if (!threads.has(String(values?.[0]))) throw Object.assign(new Error("foreign key"), { code: "23503" });
      }
      return { rows: [] };
    }) };
    const rateLimit = { getGroupInfo: vi.fn(async () => ({})), getUserInfo: vi.fn(async () => ({})) };
    const store = new MessageStore(pool as never, 1, rateLimit as never);
    const supervisor = new ListenerSupervisor(client, store, pool as never, 1, { alert: vi.fn(async () => undefined) });
    await supervisor.start(true);

    client.emit("undo", undoFixture({}, "unseen-thread"));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(supervisor.status).toBe("connected");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(eventWrites).toBe(1);
  });

  it("logs only msg_id, thread_id, and code for a data error", async () => {
    const error = Object.assign(new Error('invalid input value: "bí mật"'), { code: "22P02" });
    const context = await setup(vi.fn(async () => { throw error; }));
    await context.emit("message", messageFixture({ msgId: "m-9", content: "nội dung riêng" }, "group-9"));

    expect(context.logged).toHaveBeenCalledOnce();
    const line = JSON.parse(String(context.logged.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(Object.keys(line).sort()).toEqual(["code", "level", "msg", "msg_id", "thread_id", "time"]);
    expect(line).toMatchObject({ msg_id: "m-9", thread_id: "group-9", code: "22P02" });
    expect(context.supervisor.status).toBe("connected");
  });

  it.each([
    ["08006", "x"], ["57P01", "x"], ["57P02", "x"], ["57P03", "x"], ["53300", "x"],
    ["ECONNREFUSED", "x"], ["ECONNRESET", "x"], ["ETIMEDOUT", "x"], ["ENOTFOUND", "x"],
    [undefined, "Query read timeout"],
    [undefined, "Connection terminated due to connection timeout"],
    [undefined, "timeout exceeded when trying to connect"],
    [undefined, "Connection terminated unexpectedly"],
  ])("buffers a connection error (%s %s)", async (code, message) => {
    const error = Object.assign(new Error(message), code ? { code } : {});
    const context = await setup(vi.fn(async (): Promise<void> => undefined).mockRejectedValueOnce(error));
    await context.emit("message", messageFixture());
    expect(context.supervisor.status).toBe("db_down");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(context.store.saveMessage).toHaveBeenCalledTimes(2);
  });

  it.each(["23503", "22001", "42P01", "57014", "57P04"])("drops a non-connection SQLSTATE %s", async (code) => {
    const error = Object.assign(new Error("statement timeout"), { code });
    const context = await setup(vi.fn(async () => { throw error; }));
    await context.emit("message", messageFixture());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(context.store.saveMessage).toHaveBeenCalledOnce();
    expect(context.supervisor.status).toBe("connected");
  });

  it("keeps retrying every fifteen seconds while the database stays down", async () => {
    const save = vi.fn(async (): Promise<void> => undefined).mockRejectedValueOnce(connectionError()).mockRejectedValueOnce(connectionError());
    const context = await setup(save);
    await context.emit("message", messageFixture());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(context.supervisor.status).toBe("db_down");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(save).toHaveBeenCalledTimes(3);
    expect(context.supervisor.status).toBe("connected");
  });

  it("flushes the buffer on stop even while db_down", async () => {
    const save = vi.fn(async (): Promise<void> => undefined).mockRejectedValueOnce(connectionError());
    const context = await setup(save);
    await context.emit("message", messageFixture());
    await context.supervisor.stop();
    expect(save).toHaveBeenCalledTimes(2);
    expect(context.store.flush).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up flushing on stop after ten seconds", async () => {
    const save = vi.fn(() => new Promise<void>(() => undefined)).mockRejectedValueOnce(connectionError());
    const context = await setup(save);
    await context.emit("message", messageFixture());
    let done = false;
    void context.supervisor.stop().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it("alerts buffer_overflow at most once per ten minutes", async () => {
    const context = await setup(vi.fn(async () => { throw connectionError(); }));
    // Mười nghìn dòng log kèm stack là phần tốn nhất, mà test này không kiểm log.
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const message = messageFixture();
    for (let i = 0; i < 10_005; i += 1) context.client.emit("message", message);
    await vi.advanceTimersByTimeAsync(0);
    expect(context.alert).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 600_000);
    await context.emit("message", message);
    expect(context.alert).toHaveBeenCalledTimes(2);
  }, 30_000);

  it("stays stopped and still drains the buffer after being kicked repeatedly", async () => {
    const save = vi.fn(async (): Promise<void> => undefined).mockRejectedValueOnce(connectionError());
    const context = await setup(save);
    await context.closeThreeTimes();
    expect(context.supervisor.status).toBe("stopped");
    await context.emit("message", messageFixture());
    expect(context.supervisor.status).toBe("stopped");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(save).toHaveBeenCalledTimes(2);
    await context.emit("group_event", groupEventFixture());
    expect(context.supervisor.status).toBe("stopped");
  });

  it("still alerts kicked_repeatedly when the status cannot be recorded", async () => {
    const context = await setup();
    context.client.emit("closed", 3000);
    await vi.advanceTimersByTimeAsync(5_000);
    context.client.emit("closed", 3000);
    await vi.advanceTimersByTimeAsync(10_000);
    context.pool.query.mockRejectedValue(connectionError());
    context.client.emit("closed", 3000);
    await vi.advanceTimersByTimeAsync(0);
    expect(context.supervisor.status).toBe("stopped");
    expect(context.alert).toHaveBeenCalledWith("kicked_repeatedly", expect.any(String));
  });
});
