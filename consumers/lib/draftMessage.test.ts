import { describe, expect, it } from "vitest";
import { parseCallbackData } from "./callbackData.js";
import { confirmKeyboard, COPY_TEXT_LIMIT, draftKeyboard, escapeHtml, formatConfirmMessage, formatDraftMessage, formatSentMessage, goneText, isDraftGone, parseDraftId, parseReason, postDraft, reasonLabel, threadLabel } from "./draftMessage.js";
import { GatewayError, type GatewayDraft } from "./gateway.js";
import { DRAFT_TEXT, FALLBACK_REASON } from "../testing/profile.js";

const draft = (over: Partial<GatewayDraft> = {}): GatewayDraft => ({
  id: "123", thread_id: "t1", thread_name: "Chị Hoa <VIP>", thread_type: "user", text: "Dạ c đợi e xí nha", source: "llm", status: "draft",
  created_by: "k", approved_by: null, approved_at: null, sent_at: null, error: null, created_at: "2026-12-17T03:00:00.000Z", ...over,
});

/** Chữ Telegram trả lại sau khi bỏ thẻ HTML (để kiểm đọc ngược). */
const plain = (html: string): string => html.replace(/<\/?code>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

describe("formatDraftMessage", () => {
  it("follows the §5.4 template, escapes every untrusted string, and puts the draft in <code>", () => {
    const html = formatDraftMessage(draft({ text: "a < b & c > d </code><b>x</b>" }), "chờ anh trả lời hơn 3 giờ", FALLBACK_REASON);
    expect(html).toBe([
      "Nháp trả lời · Chị Hoa &lt;VIP&gt;",
      "Chờ anh trả lời hơn 3 giờ",
      "",
      "<code>a &lt; b &amp; c &gt; d &lt;/code&gt;&lt;b&gt;x&lt;/b&gt;</code>",
      "",
      "Mã nháp: 123 · Sửa: trả lời tin này bằng nội dung mới.",
    ].join("\n"));
    expect(html.match(/<code>/g)).toHaveLength(1);
    expect(html.match(/<\/code>/g)).toHaveLength(1);
  });

  it("one-line, capped thread label and reason; blank ⇒ fallbacks", () => {
    expect(threadLabel("  Nhóm\n  Nắng  ")).toBe("Nhóm Nắng");
    expect(threadLabel(null)).toBe("(chưa có tên)");
    expect([...threadLabel("x".repeat(200))]).toHaveLength(80);
    expect(reasonLabel("", FALLBACK_REASON)).toBe(FALLBACK_REASON);
    expect([...reasonLabel("y".repeat(300), FALLBACK_REASON)]).toHaveLength(120);
  });

  it("confirm and sent texts", () => {
    expect(formatConfirmMessage(draft(), "Anh nhờ em soạn", FALLBACK_REASON)).toBe("Gửi tin này cho Chị Hoa &lt;VIP&gt;?\nAnh nhờ em soạn\n\n<code>Dạ c đợi e xí nha</code>\n\nMã nháp: 123");
    expect(formatSentMessage(draft({ sent_at: "2026-12-17T07:05:00.000Z" }), new Date())).toBe("Đã gửi lúc 14:05 cho Chị Hoa &lt;VIP&gt;.");
    expect(formatSentMessage(draft({ sent_at: null }), new Date("2026-12-17T16:30:00.000Z"))).toBe("Đã gửi lúc 23:30 cho Chị Hoa &lt;VIP&gt;.");
    expect(escapeHtml("<&>")).toBe("&lt;&amp;&gt;");
  });

  it("gone texts by status", () => {
    expect(goneText("sent", DRAFT_TEXT)).toBe("Nháp này đã gửi rồi.");
    expect(goneText("approved", DRAFT_TEXT)).toBe("Nháp này đã gửi rồi.");
    expect(goneText("rejected", DRAFT_TEXT)).toBe("Nháp này đã bỏ rồi.");
    expect(goneText("failed", DRAFT_TEXT)).toContain("gửi lỗi");
    expect(goneText(null, DRAFT_TEXT)).toBe("Nháp này không còn.");
  });
});

describe("keyboards", () => {
  it("Chép (copy_text) only when the draft is ≤ 256 characters, then Gửi and Bỏ", () => {
    const short = draftKeyboard(draft({ text: "x".repeat(COPY_TEXT_LIMIT) }));
    expect(short).toEqual([[
      { text: "Chép", copy_text: { text: "x".repeat(256) } },
      { text: "Gửi", callback_data: "o:123:send" },
      { text: "Bỏ", callback_data: "o:123:drop" },
    ]]);
    const long = draftKeyboard(draft({ text: "x".repeat(COPY_TEXT_LIMIT + 1) }));
    expect(long).toEqual([[{ text: "Gửi", callback_data: "o:123:send" }, { text: "Bỏ", callback_data: "o:123:drop" }]]);
    // 256 ký tự nhưng 512 đơn vị UTF-16 (emoji): vẫn bỏ nút cho chắc.
    expect(draftKeyboard(draft({ text: "😀".repeat(256) }))[0]).toHaveLength(2);
    expect(confirmKeyboard("123")).toEqual([[{ text: "Gửi thật", callback_data: "o:123:ok" }, { text: "Thôi", callback_data: "o:123:no" }]]);
    for (const button of [...short.flat(), ...confirmKeyboard("9".repeat(18)).flat()]) {
      if ("callback_data" in button) {
        expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
        expect(parseCallbackData(button.callback_data)?.scope).toBe("o");
      }
    }
  });
});

describe("reading a draft message back", () => {
  it("finds 'Mã nháp: N' and the reason line in the plain text Telegram returns", () => {
    const text = plain(formatDraftMessage(draft(), "tag tên anh trong group, 3 giờ chưa thấy anh trả lời", FALLBACK_REASON));
    expect(parseDraftId(text)).toBe("123");
    expect(parseReason(text, FALLBACK_REASON)).toBe("Tag tên anh trong group, 3 giờ chưa thấy anh trả lời");
    const confirm = plain(formatConfirmMessage(draft(), "Theo ý anh: hẹn thứ 6", FALLBACK_REASON));
    expect(parseDraftId(confirm)).toBe("123");
    expect(parseReason(confirm, FALLBACK_REASON)).toBe("Theo ý anh: hẹn thứ 6");
  });

  it("chữ nháp lỡ chứa 'Mã nháp: 999' thì vẫn đọc đúng mã thật ở cuối tin", () => {
    const text = plain(formatDraftMessage(draft({ text: "Dạ Mã nháp: 999 nha a" }), "chờ anh trả lời", FALLBACK_REASON));
    expect(parseDraftId(text)).toBe("123");
    const confirm = plain(formatConfirmMessage(draft({ text: "Mã nháp: 999" }), "chờ anh trả lời", FALLBACK_REASON));
    expect(parseDraftId(confirm)).toBe("123");
  });

  it("anything else ⇒ null id / fallback reason", () => {
    expect(parseDraftId("Đã thêm: gọi anh Bình")).toBeNull();
    expect(parseDraftId(null)).toBeNull();
    expect(parseDraftId("Mã nháp: 1234567890123456789")).toBeNull();
    expect(parseReason("Đã bỏ nháp.", FALLBACK_REASON)).toBe(FALLBACK_REASON);
    expect(parseReason(null, FALLBACK_REASON)).toBe(FALLBACK_REASON);
  });

  it("isDraftGone: 404 and 409 invalid_state only", () => {
    expect(isDraftGone(new GatewayError("x", 404))).toBe(true);
    expect(isDraftGone(new GatewayError("x", 409, "invalid_state"))).toBe(true);
    expect(isDraftGone(new GatewayError("x", 409, "send_disabled"))).toBe(false);
    expect(isDraftGone(new GatewayError("x", 500))).toBe(false);
    expect(isDraftGone(new Error("x"))).toBe(false);
  });
});

describe("postDraft", () => {
  const TOKEN = "123456:ABCdefGhIJKlmNoPQRsTUVwxyz-0123456789";
  it("creates an llm draft, then sends one HTML message with the keyboard", async () => {
    const created: unknown[] = [];
    const bodies: Record<string, unknown>[] = [];
    const gateway = {
      createDraft: async (input: { thread_id: string; text: string; source: "llm" | "manual" }) => { created.push(input); return draft({ text: input.text }); },
      rejectDraft: async () => { throw new Error("should not reject"); },
    };
    const fetchMock = (async (_url: URL | RequestInfo, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }) as typeof fetch;
    await postDraft(gateway, { botToken: TOKEN, chatId: "5", fetch: fetchMock }, { id: "t1" }, "Dạ ok a", "chờ anh trả lời hơn 3 giờ", FALLBACK_REASON);
    expect(created).toEqual([{ thread_id: "t1", text: "Dạ ok a", source: "llm" }]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ chat_id: "5", parse_mode: "HTML", text: formatDraftMessage(draft({ text: "Dạ ok a" }), "chờ anh trả lời hơn 3 giờ", FALLBACK_REASON) });
    expect(bodies[0]?.reply_markup).toEqual({ inline_keyboard: draftKeyboard(draft({ text: "Dạ ok a" })) });
  });

  it("Telegram failing ⇒ rejects the fresh draft and rethrows", async () => {
    const rejected: string[] = [];
    const gateway = { createDraft: async () => draft(), rejectDraft: async (id: string) => { rejected.push(id); return draft({ status: "rejected" }); } };
    const fetchMock = (async () => new Response(JSON.stringify({ ok: false }), { status: 400 })) as typeof fetch;
    await expect(postDraft(gateway, { botToken: TOKEN, chatId: "5", fetch: fetchMock }, { id: "t1" }, "x", "y", FALLBACK_REASON)).rejects.toThrow(/HTTP 400/);
    expect(rejected).toEqual(["123"]);
  });
});
