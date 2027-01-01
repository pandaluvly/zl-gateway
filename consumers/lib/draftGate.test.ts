import { describe, expect, it } from "vitest";
import { isPoliteAck, parseAutoDraft, unansweredTail, worthDrafting } from "./draftGate.js";
import type { GatewayMessage } from "./gateway.js";

const OWNER = "1111";
let seq = 1;
const msg = (sender: string, text: string | null, over: Partial<GatewayMessage> = {}): GatewayMessage => ({
  msg_id: String(seq++), thread_id: "t1", sender_uid: sender, sender_name: sender, ts: "2026-12-17T03:00:00.000Z", type: "webchat", text, recalled_at: null, ...over,
});
const call = (action: string) => msg("khach", "sendBubbleMessage", { type: "chat.recommended", attachment: { action } });
const ctx = (...recent: GatewayMessage[]) => ({ recent, ownerSamples: [] });

describe("isPoliteAck", () => {
  it.each(["Dạ em cảm ơn ạ", "dạaa", "uki", "Okkk nha", "ừ", "dạ vâng ạ 🙏", "Dạ em cảm ơn anh nhiều lắm ạ", "Thank you anh nha", "cám ơn e", "Dạ vâng".normalize("NFD")])("%j là xác nhận", (text) => expect(isPoliteAck(text)).toBe(true));
  it.each(["ok?", "dạ anh cho em hỏi", "ok mai gửi nhé", "dạ 500k ạ", "anh ơi", "em", "cảm", "", "dạ chưa ạ", "ok còn cái kia"])("%j để Claude xét", (text) => expect(isPoliteAck(text)).toBe(false));
});

describe("worthDrafting", () => {
  it("bỏ khi chỉ có cảm ơn, sticker, thẻ sinh nhật, gọi nhỡ, ảnh không chữ, tin thu hồi, thoại chưa nghe được", () => {
    for (const last of [msg("khach", "Dạ em cảm ơn ạ"), msg("khach", null, { type: "chat.sticker" }), msg("khach", "Hôm nay là sinh nhật của bạn ấy", { type: "chat.ecard" }),
      call("recommened.misscall"), msg("khach", null, { type: "chat.photo" }), msg("khach", "giá sao em", { recalled_at: "2026-12-17T03:01:00.000Z" }), msg("khach", null, { type: "chat.voice" })]) {
      expect(worthDrafting(ctx(msg(OWNER, "gửi c nha"), last), OWNER)).toBe(false);
    }
  });
  it("câu hỏi rồi mới cảm ơn hay gọi nhỡ ⇒ vẫn soạn", () => {
    expect(worthDrafting(ctx(msg(OWNER, "gửi c nha"), msg("khach", "báo giá giúp chị"), msg("khach", "cảm ơn em"), call("recommened.misscall")), OWNER)).toBe(true);
  });
  it("thoại đã nghe được, chỉ có dấu hỏi ⇒ vẫn soạn", () => {
    expect(worthDrafting(ctx(msg("khach", null, { type: "chat.voice", transcript: "mai em qua được không" })), OWNER)).toBe(true);
    expect(worthDrafting(ctx(msg("khach", "???")), OWNER)).toBe(true);
  });
  it("chủ đã trả lời hoặc hai bên đã nói chuyện điện thoại ⇒ câu hỏi trước đó không tính", () => {
    const question = msg("khach", "báo giá giúp chị");
    expect(unansweredTail(ctx(question, msg(OWNER, "dạ 5 triệu")), OWNER)).toEqual([]);
    expect(worthDrafting(ctx(question, msg(OWNER, "dạ 5 triệu"), msg("khach", "ok em")), OWNER)).toBe(false);
    expect(worthDrafting(ctx(question, call("recommened.calltime")), OWNER)).toBe(false);
    expect(worthDrafting(ctx(), OWNER)).toBe(false);
  });
});

describe("parseAutoDraft", () => {
  it("KHÔNG ⇒ none, kể cả viết tổ hợp hay có giải thích", () => {
    for (const text of ["KHÔNG", " không. ", "KHÔNG, vì họ chỉ cảm ơn", "KHÔNG\n\nHọ chỉ cảm ơn", "KHÔNG".normalize("NFD")]) expect(parseAutoDraft(text)).toEqual({ kind: "none" });
  });
  it("NHÁP: ⇒ chữ đã làm sạch, giữ xuống dòng", () => {
    expect(parseAutoDraft('NHÁP: "Dạ c đợi e xí nha"')).toEqual({ kind: "draft", text: "Dạ c đợi e xí nha" });
    expect(parseAutoDraft("NHÁP: Dạ không ạ\nE gửi r nha")).toEqual({ kind: "draft", text: "Dạ không ạ\nE gửi r nha" });
  });
  it("còn chỗ trống ⇒ none", () => expect(parseAutoDraft("NHÁP: Dạ [giá?] ạ")).toEqual({ kind: "none" }));
  it("lỗi, rỗng, sai dạng, lẫn lời giải thích ⇒ null", () => {
    for (const text of [null, "", "NHÁP:", "Dạ ok a", "Tin này nên trả lời:\nNHÁP: Dạ", "NHÁP: Dạ ok\n\nLý do: khách hỏi"]) expect(parseAutoDraft(text)).toBeNull();
  });
});
