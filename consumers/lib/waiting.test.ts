import { describe, expect, it } from "vitest";
import type { GatewayMessage } from "./gateway.js";
import { askedBeforeAck, asksSomething, openQuestion } from "./waiting.js";

const OWNER = "1111";
let seq = 1;
const msg = (sender: string, text: string | null, over: Partial<GatewayMessage> = {}): GatewayMessage => ({
  msg_id: String(seq++), thread_id: "t1", sender_uid: sender, sender_name: sender, ts: "2026-12-17T03:00:00.000Z", type: "webchat", text, recalled_at: null, ...over,
});

describe("asksSomething", () => {
  it.each(["Mai em qua được không", "có giao chủ nhật ko ạ", "báo giá giúp chị", "em gửi chưa anh", "bao nhiêu một cái", "Cho em xin địa chỉ", "???", "được không".normalize("NFD")])("%j là hỏi hay nhờ", (text) => expect(asksSomething(text)).toBe(true));
  it.each(["không sao đâu ạ", "dạ không ạ", "em gửi rồi nha", "chưa biết nữa, mai tính", "giá tốt lắm", ""])("%j không phải", (text) => expect(asksSomething(text)).toBe(false));
});

describe("openQuestion", () => {
  it("chủ đã trả lời hoặc đã nói chuyện điện thoại thì câu hỏi cũ không tính", () => {
    const question = msg("khach", "báo giá giúp chị");
    expect(openQuestion([question, msg("khach", "cảm ơn em")], OWNER)).toBe(true);
    expect(openQuestion([question, msg(OWNER, "dạ 5 triệu"), msg("khach", "cảm ơn em")], OWNER)).toBe(false);
    expect(openQuestion([question, msg("khach", "x", { type: "chat.recommended", attachment: { action: "recommened.calltime" } }), msg("khach", "ok em")], OWNER)).toBe(false);
    expect(openQuestion([msg("khach", "báo giá giúp chị", { recalled_at: "2026-12-17T03:01:00.000Z" }), msg("khach", "ok em")], OWNER)).toBe(false);
  });
});

describe("askedBeforeAck", () => {
  it("chỉ đọc gateway khi tin cuối là xác nhận của người kia", async () => {
    const calls: string[] = [];
    const gateway = { listThreadMessages: async (_id: string, since: string) => { calls.push(since); return [msg("khach", "mai giao được không"), msg("khach", "cảm ơn em")]; } };
    for (const last of [null, msg(OWNER, "ok"), msg("khach", "mai em ghé")]) expect(await askedBeforeAck(gateway, last, OWNER)).toBe(false);
    expect(calls).toEqual([]);
    expect(await askedBeforeAck(gateway, msg("khach", "cảm ơn em"), OWNER)).toBe(true);
    expect(calls).toEqual(["2026-12-14T03:00:00.000Z"]);
  });
});
