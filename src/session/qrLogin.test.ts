import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertKind } from "../notify/index.js";
import { FakeZaloClient, RealZaloClient } from "../zalo/client.js";
import { LoginThrottle } from "../zalo/loginThrottle.js";
import { LoginQRCallbackEventType as E, type LoginQRCallback } from "../zalo/zcaTypes.js";
import { QR_CAPTION, QrLogin } from "./qrLogin.js";

const credentials = { imei: "imei", cookie: [], userAgent: "ua" };
const image = Buffer.from("fake-png");

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(client = new FakeZaloClient(), deliversQr = true) {
  const alerts: AlertKind[] = [];
  const notifier = {
    deliversQr,
    alert: vi.fn(async (kind: AlertKind) => { alerts.push(kind); }),
    sendQr: vi.fn<(image: Buffer, caption: string) => Promise<void>>(async () => undefined),
  };
  const save = vi.fn(async () => 1);
  const createClient = vi.fn(() => client);
  return { client, alerts, notifier, save, createClient, qrLogin: new QrLogin(createClient, { save }, notifier) };
}

/** Như zca-js: promise chỉ kết thúc khi có thông tin đăng nhập hoặc callback gọi abort(). */
function fakeZca(events: (emit: {
  generated(): void; expired(): void; scanned(): void; declined(): void; done(): void;
}, counts: { retry: number }) => void) {
  const client = new FakeZaloClient();
  const counts = { retry: 0 };
  client.qrScript = (callback: LoginQRCallback) => new Promise<void>((resolve, reject) => {
    const actions = { retry: () => { counts.retry += 1; }, abort: () => reject(new Error("aborted")) };
    events({
      generated: () => callback({ type: E.QRCodeGenerated, data: { code: "c", image: image.toString("base64"), token: "t", options: { enabledCheckOCR: false, enabledMultiLayer: false } }, actions: { ...actions, saveToFile: async () => undefined } }),
      expired: () => callback({ type: E.QRCodeExpired, data: null, actions }),
      scanned: () => callback({ type: E.QRCodeScanned, data: { avatar: "", display_name: "Minh" }, actions }),
      declined: () => callback({ type: E.QRCodeDeclined, data: { code: "c" }, actions }),
      done: () => { callback({ type: E.GotLoginInfo, data: credentials as never, actions: null }); resolve(); },
    }, counts);
  });
  return { client, counts };
}

describe("QrLogin", () => {
  it("sends the QR image, reports the scan, then saves the login", async () => {
    const { client } = fakeZca((zca) => { zca.generated(); zca.scanned(); zca.done(); });
    const context = setup(client);
    await expect(context.qrLogin.run()).resolves.toEqual({ status: "ok", client });
    expect(context.notifier.sendQr).toHaveBeenCalledExactlyOnceWith(image, QR_CAPTION);
    expect(context.save).toHaveBeenCalledExactlyOnceWith(credentials, "fake-owner");
    expect(context.alerts).toEqual(["qr_scanned", "login_ok"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries an expired code five times, then stops", async () => {
    const { client, counts } = fakeZca((zca) => { for (let i = 0; i < 6; i += 1) { zca.generated(); zca.expired(); } });
    const context = setup(client);
    await expect(context.qrLogin.run()).resolves.toEqual({ status: "expired" });
    expect(counts.retry).toBe(5);
    expect(context.notifier.sendQr).toHaveBeenCalledTimes(6);
    expect(context.alerts).toEqual(["qr_expired"]);
    expect(context.save).not.toHaveBeenCalled();
  });

  it("stops when the phone declines", async () => {
    const { client } = fakeZca((zca) => { zca.generated(); zca.scanned(); zca.declined(); });
    const context = setup(client);
    await expect(context.qrLogin.run()).resolves.toEqual({ status: "declined" });
    expect(context.alerts).toEqual(["qr_scanned", "qr_declined"]);
    expect(context.save).not.toHaveBeenCalled();
  });

  it("reports any other failure without throwing", async () => {
    const context = setup();
    context.client.qrScript = async () => { throw new Error("network"); };
    await expect(context.qrLogin.run()).resolves.toEqual({ status: "failed" });
    expect(context.alerts).toEqual(["qr_failed"]);
  });

  it("gives up on a flow that never settles and aborts any code it produces later", async () => {
    let callback: LoginQRCallback | undefined;
    const context = setup();
    context.client.qrScript = (given) => { callback = given; return new Promise<void>(() => undefined); };
    const result = context.qrLogin.run();
    await vi.advanceTimersByTimeAsync(900_000);
    await expect(result).resolves.toEqual({ status: "failed" });

    const abort = vi.fn();
    callback?.({ type: E.QRCodeExpired, data: null, actions: { abort, retry: vi.fn() } });
    expect(abort).toHaveBeenCalledOnce();
  });

  it("runs one flow at a time and at most one automatic flow every ten minutes, except login:qr", async () => {
    let finish = (): void => undefined;
    const context = setup();
    context.client.qrScript = () => new Promise<void>((_, reject) => { finish = () => reject(new Error("x")); });
    const first = context.qrLogin.run();
    await expect(context.qrLogin.run({ manual: true })).resolves.toEqual({ status: "busy" });
    finish();
    await first;

    await vi.advanceTimersByTimeAsync(599_999);
    await expect(context.qrLogin.run()).resolves.toEqual({ status: "throttled" });
    context.client.qrScript = async () => { throw new Error("x"); };
    await expect(context.qrLogin.run({ manual: true })).resolves.toEqual({ status: "failed" });
    await vi.advanceTimersByTimeAsync(600_000);
    await expect(context.qrLogin.run()).resolves.toEqual({ status: "failed" });
    expect(context.createClient).toHaveBeenCalledTimes(3);
  });

  it("does not ask Zalo for a code when nothing can deliver it", async () => {
    const context = setup(new FakeZaloClient(), false);
    await expect(context.qrLogin.run({ manual: true })).resolves.toEqual({ status: "unavailable" });
    expect(context.createClient).not.toHaveBeenCalled();
  });
});

// loginQR thật của zca-js 2.4.0 với fetch giả: giữ đúng giả định về retry()/abort() khi nâng thư viện.
describe("QrLogin against the real zca-js loginQR", () => {
  function stubZaloHttp(confirm: "declined" | "never-scanned") {
    const paths: string[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body));
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const { hostname, pathname } = new URL(url);
      expect(["id.zalo.me", "jr.chat.zalo.me"]).toContain(hostname);
      paths.push(pathname);
      if (pathname === "/account") return new Response("https://stc-zlogin.zdn.vn/main-1.2.3.js");
      if (pathname.endsWith("/qr/generate")) return json({ data: { code: "c", image: `data:image/png;base64,${image.toString("base64")}` } });
      if (pathname.endsWith("/qr/waiting-scan")) {
        if (confirm === "declined") return json({ error_code: 0, data: { display_name: "Minh", avatar: "" } });
        return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      if (pathname.endsWith("/qr/waiting-confirm")) return json({ error_code: -13 });
      return json({});
    });
    return paths;
  }
  const real = () => {
    const context = setup();
    const sessions = { getCredentials: async () => ({}) };
    return { ...context, qrLogin: new QrLogin(() => new RealZaloClient(sessions, new LoginThrottle(0)), { save: context.save }, context.notifier) };
  };

  it("settles after a decline instead of hanging", async () => {
    stubZaloHttp("declined");
    const context = real();
    const result = context.qrLogin.run();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toEqual({ status: "declined" });
    expect(context.notifier.sendQr).toHaveBeenCalledExactlyOnceWith(image, QR_CAPTION);
    expect(context.alerts).toEqual(["qr_scanned", "qr_declined"]);
  });

  it("gets a fresh code after each expiry and stops after the sixth", async () => {
    const paths = stubZaloHttp("never-scanned");
    const context = real();
    const result = context.qrLogin.run();
    await vi.advanceTimersByTimeAsync(700_000);
    await expect(result).resolves.toEqual({ status: "expired" });
    expect(paths.filter((path) => path.endsWith("/qr/generate"))).toHaveLength(6);
    expect(context.notifier.sendQr).toHaveBeenCalledTimes(6);
    expect(context.alerts).toEqual(["qr_expired"]);
  });
});
