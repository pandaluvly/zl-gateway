import { describe, expect, it, vi } from "vitest";
import { answerCallbackQuery, editMessageText, getUpdates, removeReplyMarkup, sendTelegram, splitMessage, TelegramError } from "./telegram.js";

const TOKEN = "123456:ABCdefGhIJKlmNoPQRsTUVwxyz-0123456789";
const CHAT = "987654321";

type Call = { url: string; body: { chat_id: string; text: string; disable_web_page_preview: boolean; parse_mode?: string; reply_markup?: unknown } & Record<string, unknown>; method: string | undefined; signal?: AbortSignal | null };

function fakeFetch(respond: (call: number) => Response | Error = () => new Response(JSON.stringify({ ok: true, result: {} }))) {
  const calls: Call[] = [];
  const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)), method: init?.method, signal: init?.signal });
    const result = respond(calls.length);
    if (result instanceof Error) throw result;
    return result;
  }) as typeof fetch;
  return { calls, fetchMock };
}

describe("splitMessage", () => {
  it("keeps a short text as one message", () => {
    expect(splitMessage("a\nb\n\nc", 100)).toEqual(["a\nb\n\nc"]);
  });

  it("splits at line boundaries and never exceeds the limit", () => {
    const text = ["aaaa", "bbbb", "cccc", "dddd"].join("\n");
    expect(splitMessage(text, 9)).toEqual(["aaaa\nbbbb", "cccc\ndddd"]);
    const long = Array.from({ length: 50 }, (_, i) => `dong so ${i}`).join("\n");
    const chunks = splitMessage(long, 60);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(60);
    expect(chunks.join("\n")).toBe(long);
  });

  it("hard-cuts a single line longer than the limit without splitting a code point", () => {
    const chunks = splitMessage(`ab\n${"😀".repeat(10)}\ncd`, 8);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(8);
    expect(chunks.join("")).toContain("😀".repeat(2));
    expect([...chunks.join("\n")].filter((c) => c === "😀")).toHaveLength(10);
    expect(chunks.join("\n")).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it("returns nothing for an empty text", () => {
    expect(splitMessage("", 10)).toEqual([]);
    expect(splitMessage("\n\n", 10)).toEqual([]);
  });
});

describe("sendTelegram", () => {
  it("POSTs JSON to sendMessage with chat_id, text, disable_web_page_preview and no parse_mode", async () => {
    const f = fakeFetch();
    const sent = await sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "Xin chào *không parse* <b>x</b>", fetch: f.fetchMock });
    expect(sent).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(f.calls[0]?.method).toBe("POST");
    expect(f.calls[0]?.body).toEqual({ chat_id: CHAT, text: "Xin chào *không parse* <b>x</b>", disable_web_page_preview: true });
  });

  it("sends a long text as several messages in order", async () => {
    const f = fakeFetch();
    const text = Array.from({ length: 10 }, (_, i) => `${i}`.repeat(30)).join("\n");
    const sent = await sendTelegram({ botToken: TOKEN, chatId: CHAT, text, fetch: f.fetchMock, chunkLimit: 100 });
    expect(sent).toBe(f.calls.length);
    expect(sent).toBeGreaterThan(1);
    expect(f.calls.map((c) => c.body.text).join("\n")).toBe(text);
  });

  it("does not leak the token when fetch throws", async () => {
    const f = fakeFetch(() => new Error(`connect ECONNREFUSED https://api.telegram.org/bot${TOKEN}/sendMessage`));
    const error = await sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "x", fetch: f.fetchMock }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramError);
    const message = (error as TelegramError).message;
    expect(message).toContain("network");
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain("api.telegram.org");
  });

  it("reports a timeout", async () => {
    const f = fakeFetch(() => Object.assign(new Error("aborted"), { name: "TimeoutError" }));
    await expect(sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "x", fetch: f.fetchMock })).rejects.toThrow(/timeout/);
  });

  it("marks transport errors (no HTTP response) with transport network/timeout and no status; HTTP errors have a status and no transport", async () => {
    const caught = async (promise: Promise<unknown>): Promise<TelegramError> => {
      try {
        await promise;
      } catch (error) {
        return error as TelegramError;
      }
      throw new Error("expected a rejection");
    };
    const net = await caught(sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "x", fetch: fakeFetch(() => new TypeError("fetch failed")).fetchMock }));
    expect([net.transport, net.status]).toEqual(["network", undefined]);
    const slow = await caught(getUpdates({ botToken: TOKEN, timeoutSec: 0, fetch: fakeFetch(() => Object.assign(new Error("aborted"), { name: "TimeoutError" })).fetchMock }));
    expect([slow.transport, slow.status]).toEqual(["timeout", undefined]);
    const http = await caught(getUpdates({ botToken: TOKEN, timeoutSec: 0, fetch: fakeFetch(() => new Response("{}", { status: 409 })).fetchMock }));
    expect([http.transport, http.status]).toEqual([undefined, 409]);
  });

  it("reports HTTP status and the Telegram description with the token removed", async () => {
    const body = { ok: false, error_code: 400, description: `Bad Request: chat not found ${TOKEN}` };
    const f = fakeFetch(() => new Response(JSON.stringify(body), { status: 400 }));
    const error = await sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "nội dung riêng tư", fetch: f.fetchMock }).catch((e: unknown) => e);
    const message = (error as TelegramError).message;
    expect(error).toBeInstanceOf(TelegramError);
    expect((error as TelegramError).status).toBe(400);
    expect(message).toContain("HTTP 400");
    expect(message).toContain("chat not found");
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain("nội dung riêng tư");
  });

  it("reports only the status when the error body is not JSON", async () => {
    const f = fakeFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "x", fetch: f.fetchMock })).rejects.toThrow("Telegram sendMessage failed: HTTP 502");
  });

  it("fails when Telegram answers 200 with ok:false, and stops at the failed part", async () => {
    const f = fakeFetch((call) => new Response(JSON.stringify({ ok: call === 1 }), { status: 200 }));
    const text = "a".repeat(60) + "\n" + "b".repeat(60) + "\n" + "c".repeat(60);
    await expect(sendTelegram({ botToken: TOKEN, chatId: CHAT, text, fetch: f.fetchMock, chunkLimit: 70 })).rejects.toThrow(/part 2\/3/);
    expect(f.calls).toHaveLength(2);
  });
});

describe("sendTelegram with buttons", () => {
  const keyboard = [[{ text: "Xong 1", callback_data: "t:1:done" }, { text: "Mai 1", callback_data: "t:1:snooze" }]];

  it("adds reply_markup.inline_keyboard and keeps everything else", async () => {
    const f = fakeFetch();
    await sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "việc 1", replyMarkup: keyboard, fetch: f.fetchMock });
    expect(f.calls[0]?.body).toEqual({ chat_id: CHAT, text: "việc 1", disable_web_page_preview: true, reply_markup: { inline_keyboard: keyboard } });
  });

  it("omits reply_markup for an empty keyboard, and puts it on the last part only", async () => {
    const f = fakeFetch();
    await sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "x", replyMarkup: [], fetch: f.fetchMock });
    expect(f.calls[0]?.body).not.toHaveProperty("reply_markup");
    const g = fakeFetch();
    await sendTelegram({ botToken: TOKEN, chatId: CHAT, text: ["a".repeat(40), "b".repeat(40)].join("\n"), chunkLimit: 50, replyMarkup: keyboard, fetch: g.fetchMock });
    expect(g.calls).toHaveLength(2);
    expect(g.calls[0]?.body).not.toHaveProperty("reply_markup");
    expect(g.calls[1]?.body.reply_markup).toEqual({ inline_keyboard: keyboard });
  });
});

describe("editMessageText / answerCallbackQuery", () => {
  it("edits a message with plain text and optional buttons", async () => {
    const f = fakeFetch();
    await editMessageText({ botToken: TOKEN, chatId: CHAT, messageId: 55, text: "Đã tạo lịch", fetch: f.fetchMock });
    expect(f.calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/editMessageText`);
    expect(f.calls[0]?.body).toEqual({ chat_id: CHAT, message_id: 55, text: "Đã tạo lịch", disable_web_page_preview: true });
  });

  it("answers a callback query, cutting the text at 200 characters", async () => {
    const f = fakeFetch();
    await answerCallbackQuery({ botToken: TOKEN, callbackQueryId: "cb1", text: "x".repeat(300), fetch: f.fetchMock });
    expect(f.calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/answerCallbackQuery`);
    expect(f.calls[0]?.body.callback_query_id).toBe("cb1");
    expect([...String(f.calls[0]?.body.text)]).toHaveLength(200);
    await answerCallbackQuery({ botToken: TOKEN, callbackQueryId: "cb2", fetch: f.fetchMock });
    expect(f.calls[1]?.body).toEqual({ callback_query_id: "cb2" });
  });

  it("never leaks the token in an error", async () => {
    const f = fakeFetch(() => new Response(JSON.stringify({ ok: false, description: `Bad Request: query is too old ${TOKEN}` }), { status: 400 }));
    const error = await answerCallbackQuery({ botToken: TOKEN, callbackQueryId: "cb1", text: "riêng tư", fetch: f.fetchMock }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TelegramError);
    expect((error as TelegramError).status).toBe(400);
    expect((error as TelegramError).message).toContain("answerCallbackQuery failed: HTTP 400");
    expect((error as TelegramError).message).not.toContain(TOKEN);
    const net = await editMessageText({ botToken: TOKEN, chatId: CHAT, messageId: 1, text: "x", fetch: fakeFetch(() => new Error(`ECONNRESET ${TOKEN}`)).fetchMock }).catch((e: unknown) => e);
    expect((net as TelegramError).message).toBe("Telegram editMessageText failed: network");
  });
});

describe("getUpdates", () => {
  const ok = (result: unknown) => () => new Response(JSON.stringify({ ok: true, result }));

  it("sends offset, timeout and allowed_updates, and waits timeoutSec + 10s for the fetch", async () => {
    const f = fakeFetch(ok([]));
    await getUpdates({ botToken: TOKEN, offset: 8, timeoutSec: 50, allowedUpdates: ["callback_query"], fetch: f.fetchMock });
    expect(f.calls[0]?.url).toBe(`https://api.telegram.org/bot${TOKEN}/getUpdates`);
    expect(f.calls[0]?.body).toEqual({ timeout: 50, offset: 8, allowed_updates: ["callback_query"] });
    const first = fakeFetch(ok([]));
    await getUpdates({ botToken: TOKEN, timeoutSec: 0, fetch: first.fetchMock });
    expect(first.calls[0]?.body).toEqual({ timeout: 0 });
  });

  it("applies a fetch timeout of timeoutSec + 10 seconds", async () => {
    const delays: number[] = [];
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => { delays.push(ms); return new AbortController().signal; });
    await getUpdates({ botToken: TOKEN, timeoutSec: 50, fetch: fakeFetch(ok([])).fetchMock });
    await getUpdates({ botToken: TOKEN, timeoutSec: 0, fetch: fakeFetch(ok([])).fetchMock });
    await getUpdates({ botToken: TOKEN, timeoutSec: 0, timeoutMs: 5_000, fetch: fakeFetch(ok([])).fetchMock });
    spy.mockRestore();
    expect(delays).toEqual([60_000, 10_000, 5_000]);
  });

  it("normalises callbacks, messages and other updates, and drops items without an update_id", async () => {
    const f = fakeFetch(ok([
      { update_id: 10, callback_query: { id: "c1", from: { id: 5, first_name: "X" }, message: { message_id: 3, chat: { id: 5, type: "private" }, text: "Tạo lịch X?" }, data: "t:1:done" } },
      { update_id: 11, message: { message_id: 4, from: { id: 5 }, chat: { id: 5 }, text: "chào", date: 1_800_000_000 } },
      { update_id: 12, edited_message: {} },
      { update_id: 13, callback_query: { id: "c2" } },
      { update_id: 14, callback_query: { from: 5 } },
      { update_id: 15, message: { chat: { id: 5 } } },
      { update_id: 16, message: "rác" },
      { no_id: true },
      "rác",
    ]));
    expect(await getUpdates({ botToken: TOKEN, timeoutSec: 0, fetch: f.fetchMock })).toEqual([
      { updateId: 10, kind: "callback_query", callback: { id: "c1", fromId: 5, chatId: 5, data: "t:1:done", messageId: 3, messageText: "Tạo lịch X?" }, message: null },
      { updateId: 11, kind: "message", callback: null, message: { messageId: 4, fromId: 5, chatId: 5, text: "chào", date: 1_800_000_000, replyTo: null } },
      { updateId: 12, kind: "other", callback: null, message: null },
      { updateId: 13, kind: "callback_query", callback: { id: "c2", fromId: null, chatId: null, data: null, messageId: null, messageText: null }, message: null },
      { updateId: 14, kind: "callback_query", callback: null, message: null },
      { updateId: 15, kind: "message", callback: null, message: { messageId: null, fromId: null, chatId: 5, text: null, date: null, replyTo: null } },
      { updateId: 16, kind: "message", callback: null, message: null },
    ]);
  });

  it("fails without the token when Telegram refuses or answers with a non-list", async () => {
    const conflict = fakeFetch(() => new Response(JSON.stringify({ ok: false, description: `Conflict: terminated by other getUpdates request ${TOKEN}` }), { status: 409 }));
    const error = await getUpdates({ botToken: TOKEN, timeoutSec: 0, fetch: conflict.fetchMock }).catch((e: unknown) => e);
    expect((error as TelegramError).status).toBe(409);
    expect((error as TelegramError).message).toContain("HTTP 409");
    expect((error as TelegramError).message).not.toContain(TOKEN);
    await expect(getUpdates({ botToken: TOKEN, timeoutSec: 0, fetch: fakeFetch(ok({ not: "a list" })).fetchMock })).rejects.toThrow(/unexpected result/);
  });
});

describe("HTML drafts, copy_text buttons, reply_to_message", () => {
  const ok = (result: unknown = {}) => () => new Response(JSON.stringify({ ok: true, result }));
  it("sendTelegram with parseMode HTML sends parse_mode and never splits", async () => {
    const f = fakeFetch(ok());
    const text = `<code>${"a".repeat(5000)}</code>`;
    expect(await sendTelegram({ botToken: TOKEN, chatId: CHAT, text, parseMode: "HTML", fetch: f.fetchMock, chunkLimit: 100 })).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.body).toMatchObject({ parse_mode: "HTML", text });
  });

  it("plain sends stay without parse_mode", async () => {
    const f = fakeFetch(ok());
    await sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "<b>x</b>", fetch: f.fetchMock });
    expect(f.calls[0]?.body).not.toHaveProperty("parse_mode");
  });

  it("serialises a copy_text button next to callback buttons, and edits with parse_mode", async () => {
    const f = fakeFetch(ok());
    const keyboard = [[{ text: "Chép", copy_text: { text: "Dạ ok a" } }, { text: "Gửi", callback_data: "o:1:send" }]];
    await sendTelegram({ botToken: TOKEN, chatId: CHAT, text: "x", replyMarkup: keyboard, fetch: f.fetchMock });
    expect(f.calls[0]?.body.reply_markup).toEqual({ inline_keyboard: keyboard });
    await editMessageText({ botToken: TOKEN, chatId: CHAT, messageId: 7, text: "<code>y</code>", parseMode: "HTML", replyMarkup: keyboard, fetch: f.fetchMock });
    expect(f.calls[1]?.url).toContain("/editMessageText");
    expect(f.calls[1]?.body).toMatchObject({ parse_mode: "HTML", message_id: 7, reply_markup: { inline_keyboard: keyboard } });
  });

  it("removeReplyMarkup sends an empty inline keyboard", async () => {
    const f = fakeFetch(ok());
    await removeReplyMarkup({ botToken: TOKEN, chatId: CHAT, messageId: 9, fetch: f.fetchMock });
    expect(f.calls[0]?.url).toContain("/editMessageReplyMarkup");
    expect(f.calls[0]?.body).toEqual({ chat_id: CHAT, message_id: 9, reply_markup: { inline_keyboard: [] } });
  });

  it("getUpdates reads reply_to_message (id + plain text)", async () => {
    const f = fakeFetch(ok([
      { update_id: 1, message: { message_id: 4, from: { id: 5 }, chat: { id: 5 }, text: "sửa", date: 1, reply_to_message: { message_id: 3, text: "Nháp trả lời · X\nMã nháp: 12" } } },
      { update_id: 2, message: { message_id: 5, from: { id: 5 }, chat: { id: 5 }, text: "ảnh", reply_to_message: { message_id: 3 } } },
    ]));
    const updates = await getUpdates({ botToken: TOKEN, timeoutSec: 0, fetch: f.fetchMock });
    expect(updates[0]?.message?.replyTo).toEqual({ messageId: 3, text: "Nháp trả lời · X\nMã nháp: 12" });
    expect(updates[1]?.message?.replyTo).toEqual({ messageId: 3, text: null });
  });
});
