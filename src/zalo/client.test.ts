import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeListener extends EventEmitter {
  start = vi.fn();
  stop = vi.fn();
}
const listeners: FakeListener[] = [];
const sendMessage = vi.fn(async (): Promise<unknown> => ({ message: { msgId: 11 }, attachment: [] }));
const login = vi.fn(async () => {
  const listener = new FakeListener();
  listeners.push(listener);
  return { listener, getOwnId: () => "me", sendMessage };
});

vi.mock("zca-js", () => ({ Zalo: class { login = login; loginQR = login; } }));

import { RealZaloClient } from "./client.js";
import { isLoginRejected } from "./loginError.js";
import { LoginThrottle } from "./loginThrottle.js";

const session = { getCredentials: async () => ({}) };

beforeEach(() => {
  listeners.length = 0;
  login.mockClear();
  sendMessage.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("RealZaloClient", () => {
  it("rebinds listener handlers after login creates a new API instance", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    const handler = vi.fn();
    client.on("message", handler);

    await client.login();
    await client.login();

    expect(listeners).toHaveLength(2);
    expect(listeners[0]?.listeners("message")).toEqual([handler]);
    expect(listeners[1]?.listeners("message")).toEqual([handler]);
  });

  it("detaches handlers on stop so the old listener cannot report a close or crash on error", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    const closed = vi.fn();
    client.on("closed", closed);
    await client.login();
    client.start();

    client.stop();
    expect(listeners[0]?.stop).toHaveBeenCalledOnce();
    listeners[0]?.emit("closed", 1000);
    expect(() => listeners[0]?.emit("error", new Error("closed before open"))).not.toThrow();
    expect(closed).not.toHaveBeenCalled();

    client.start();
    listeners[0]?.emit("closed", 1006);
    expect(closed).toHaveBeenCalledOnce();
  });

  it("never logs in to Zalo more than once every sixty seconds", async () => {
    vi.useFakeTimers();
    const client = new RealZaloClient(session, new LoginThrottle());
    await client.login();
    const second = client.login();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(login).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(login).toHaveBeenCalledTimes(2);
  });

  it("reports an unreadable session as rejected without keeping its content", async () => {
    const client = new RealZaloClient({ getCredentials: async () => { throw new SyntaxError("cookie=abc"); } }, new LoginThrottle(0));
    const error = await client.login().then(() => undefined, (reason: unknown) => reason);
    expect(isLoginRejected(error)).toBe(true);
    expect(String(error)).not.toContain("abc");
    expect(login).not.toHaveBeenCalled();
  });

  it("sends text alone as a plain string, and refuses without SEND_MODE=approve", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    await expect(client.sendMessage("Chào", "u1", "user")).rejects.toThrow("send disabled");
    expect(sendMessage).not.toHaveBeenCalled();
    vi.stubEnv("SEND_MODE", "approve");
    await expect(client.sendMessage("Chào", "u1", "user")).resolves.toEqual({ msgId: "11", msgIds: ["11"] });
    expect(sendMessage).toHaveBeenCalledWith("Chào", "u1", 0);
  });

  it("sends text and files in ONE zca-js call, as { msg, attachments } with the metadata zca-js 2.4.0 reads", async () => {
    vi.stubEnv("SEND_MODE", "approve");
    sendMessage.mockResolvedValueOnce({ message: null, attachment: [{ msgId: 21 }, { msgId: 22 }] });
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    const image = Buffer.from("img");
    const file = Buffer.from("%PDF");
    const result = await client.sendMessage("", "g1", "group", [
      { data: image, filename: "anh.jpg", totalSize: 3, width: 10, height: 20 },
      { data: file, filename: "bao-gia.pdf", totalSize: 4 },
    ]);
    expect(result).toEqual({ msgId: "21", msgIds: ["21", "22"] });
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith({
      msg: "",
      attachments: [
        { data: image, filename: "anh.jpg", metadata: { totalSize: 3, width: 10, height: 20 } },
        { data: file, filename: "bao-gia.pdf", metadata: { totalSize: 4 } },
      ],
    }, "g1", 1);
  });

  it("is ready to listen after a QR login, without a second login", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.loginQR(() => undefined);
    const handler = vi.fn();
    client.on("message", handler);
    client.start();

    expect(login).toHaveBeenCalledOnce();
    expect(client.getOwnId()).toBe("me");
    expect(listeners[0]?.listeners("message")).toEqual([handler]);
    expect(listeners[0]?.start).toHaveBeenCalledOnce();
  });
});
