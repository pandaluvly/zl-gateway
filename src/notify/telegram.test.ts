import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogNotifier } from "./index.js";
import { ALERT_TEXT, createNotifier, RETRY_DELAYS_MS, TelegramNotifier } from "./telegram.js";

const TOKEN = "999:FAKE-TOKEN";
let printed: string[];

beforeEach(() => {
  printed = [];
  for (const method of ["log", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((line: unknown) => { printed.push(String(line)); });
  }
});
afterEach(() => vi.restoreAllMocks());

const ok = () => vi.fn<typeof fetch>(async () => new Response("{}"));
const noWait = () => vi.fn<(ms: number) => Promise<void>>(async () => {});
/** fetch giả trả lần lượt từng kết quả trong danh sách (Response hoặc lỗi ném ra). */
const sequence = (...results: (Response | Error)[]) => {
  let index = 0;
  return vi.fn<typeof fetch>(async () => {
    const result = results[Math.min(index++, results.length - 1)]!;
    if (result instanceof Error) throw result;
    return result;
  });
};
const fetchFailed = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });

describe("TelegramNotifier", () => {
  it("posts the Vietnamese sentence to sendMessage with a ten second timeout, keeping detail local", async () => {
    const request = ok();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await new TelegramNotifier(TOKEN, "42", request).alert("kicked_repeatedly", "chi-tiet-noi-bo");

    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ chat_id: "42", text: ALERT_TEXT.kicked_repeatedly });
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(printed.join("\n")).not.toContain("FAKE-TOKEN");
  });

  it("tells Minh how to get a QR code when the session is lost", () => {
    expect(ALERT_TEXT.need_qr).toContain("ZL gateway mất phiên, cần quét QR lại.");
    expect(ALERT_TEXT.need_qr).toContain("node dist/cli.js login:qr");
  });

  it("uploads the QR image as multipart with sendPhoto", async () => {
    const request = ok();
    await new TelegramNotifier(TOKEN, "42", request).sendQr(Buffer.from("png-bytes"), "chu thich");

    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe(`https://api.telegram.org/bot${TOKEN}/sendPhoto`);
    const form = init?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("chat_id")).toBe("42");
    expect(form.get("caption")).toBe("chu thich");
    const photo = form.get("photo") as File;
    expect(photo.name).toBe("qr.png");
    expect(photo.type).toBe("image/png");
    await expect(photo.text()).resolves.toBe("png-bytes");
    // fetch tự đặt content-type kèm boundary.
    expect(init?.headers).toBeUndefined();
  });

  it.each([
    ["network failure", async () => { throw new TypeError(`fetch failed https://api.telegram.org/bot${TOKEN}`); }],
    ["HTTP error", async () => new Response(`bad bot${TOKEN}`, { status: 401 })],
  ])("only warns on a %s, without the token or URL", async (_name, request) => {
    const notifier = new TelegramNotifier(TOKEN, "42", request, noWait());
    await expect(notifier.alert("need_qr")).resolves.toBeUndefined();
    await expect(notifier.sendQr(Buffer.from("x"), "c")).resolves.toBeUndefined();
    const lines = printed.join("\n");
    expect(lines).toContain("Telegram request failed");
    expect(lines).not.toContain("FAKE-TOKEN");
    expect(lines).not.toContain("api.telegram.org");
  });

  it("is used only when both the token and the chat id are configured", () => {
    expect(createNotifier({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "42" })).toBeInstanceOf(TelegramNotifier);
    expect(createNotifier({ TELEGRAM_BOT_TOKEN: TOKEN })).toBeInstanceOf(LogNotifier);
    expect(createNotifier({ TELEGRAM_CHAT_ID: "42" })).toBeInstanceOf(LogNotifier);
  });
});

describe("TelegramNotifier retries", () => {
  it("retries a network error after 2s then 5s, and succeeds on the third try", async () => {
    const request = sequence(fetchFailed(), new DOMException("timed out", "TimeoutError"), new Response("{}"));
    const sleep = noWait();
    await new TelegramNotifier(TOKEN, "42", request, sleep).alert("need_qr");
    expect(request).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([...RETRY_DELAYS_MS]);
    const lines = printed.join("\n");
    expect(lines).toContain("ECONNRESET");
    expect(lines).not.toContain("gave up");
    expect(lines).not.toContain("FAKE-TOKEN");
  });

  it("gives up after three attempts and still does not throw", async () => {
    const request = sequence(new Response("", { status: 502 }));
    const sleep = noWait();
    await expect(new TelegramNotifier(TOKEN, "42", request, sleep).alert("need_qr")).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(printed.join("\n")).toContain("Telegram request gave up");
  });

  it.each([400, 401, 403, 404])("does not retry HTTP %i", async (status) => {
    const request = sequence(new Response("{}", { status }));
    const sleep = noWait();
    await new TelegramNotifier(TOKEN, "42", request, sleep).alert("need_qr");
    expect(request).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("waits for retry_after on 429 when it is longer than the default delay", async () => {
    const tooMany = new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 12 } }), { status: 429 });
    const request = sequence(tooMany, new Response("{}"));
    const sleep = noWait();
    await new TelegramNotifier(TOKEN, "42", request, sleep).alert("need_qr");
    expect(request).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([12_000]);
  });

  it("retries 429 without a readable retry_after using the default delay", async () => {
    const request = sequence(new Response("not json", { status: 429 }), new Response("{}"));
    const sleep = noWait();
    await new TelegramNotifier(TOKEN, "42", request, sleep).alert("need_qr");
    expect(request).toHaveBeenCalledTimes(2);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([RETRY_DELAYS_MS[0]]);
  });

  it("gives up at once when retry_after is longer than 30 seconds", async () => {
    const request = sequence(new Response(JSON.stringify({ parameters: { retry_after: 120 } }), { status: 429 }));
    const sleep = noWait();
    await new TelegramNotifier(TOKEN, "42", request, sleep).alert("need_qr");
    expect(request).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(printed.join("\n")).toContain("Telegram request gave up");
  });

  it("re-sends the same QR photo on retry with a fresh timeout signal", async () => {
    const request = sequence(fetchFailed(), new Response("{}"));
    await new TelegramNotifier(TOKEN, "42", request, noWait()).sendQr(Buffer.from("png-bytes"), "c");
    expect(request).toHaveBeenCalledTimes(2);
    const first = request.mock.calls[0]![1]!;
    const second = request.mock.calls[1]![1]!;
    expect(second.body).toBe(first.body);
    expect((second.body as FormData).get("photo")).toBeInstanceOf(File);
    expect(second.signal).not.toBe(first.signal);
  });
});
