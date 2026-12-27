import { describe, expect, it } from "vitest";
import { isAckOnly } from "./ack.js";

const msg = (text: string | null, type: string | null = "webchat", recalled_at: string | null = null) => ({ type, text, recalled_at });

describe("isAckOnly", () => {
  it("sticker và gif luôn là xác nhận, kể cả không có chữ", () => {
    expect(isAckOnly(msg(null, "chat.sticker"))).toBe(true);
    expect(isAckOnly(msg(null, "chat.gif"))).toBe(true);
  });

  it("tin thoại, ảnh, video, file vẫn là chờ trả lời, kể cả có chữ khớp", () => {
    expect(isAckOnly(msg(null, "chat.voice"))).toBe(false);
    expect(isAckOnly(msg("ok", "chat.photo"))).toBe(false);
    expect(isAckOnly(msg("ok", "chat.video.msg"))).toBe(false);
    expect(isAckOnly(msg("ok", "share.file"))).toBe(false);
  });

  it("cuộc gọi đã nói chuyện thì không còn chờ, gọi nhỡ thì vẫn chờ", () => {
    const call = (action: string) => ({ ...msg("sendBubbleMessage · Cuộc gọi", "chat.recommended"), attachment: { action } });
    expect(isAckOnly(call("recommened.calltime"))).toBe(true);
    expect(isAckOnly(call("recommened.misscall"))).toBe(false);
    expect(isAckOnly(call("recommened.link"))).toBe(false);
  });

  it("tin thu hồi không phải xác nhận", () => {
    expect(isAckOnly(msg("ok", "webchat", "2026-12-15T01:00:00.000Z"))).toBe(false);
    expect(isAckOnly(msg(null, "chat.sticker", "2026-12-15T01:00:00.000Z"))).toBe(false);
  });

  it.each(["ok", "Ok ạ!", "OK a", "Dạ vâng", "dạ vâng.", "  Vâng ạ  ", "Ừ", "ừm...", "Okie", "okela", "thanks", "Thank you!", "tks", "cảm ơn anh nhiều", "Cám ơn chị!", "camon a", "dạ ok", "ok em", "ok e", "ok anh", "ok?"])(
    "%j là xác nhận",
    (text) => expect(isAckOnly(msg(text))).toBe(true),
  );

  it("chữ viết dạng tổ hợp (NFD) vẫn nhận ra", () => {
    expect(isAckOnly(msg("Dạ vâng".normalize("NFD")))).toBe(true);
  });

  it("bỏ emoji và dấu câu ở hai đầu", () => {
    expect(isAckOnly(msg("👍 ok"))).toBe(true);
    expect(isAckOnly(msg("ok ạ 🙏🙏"))).toBe(true);
    expect(isAckOnly(msg("...Dạ vâng!!! 😊"))).toBe(true);
  });

  it("chỉ có emoji là xác nhận", () => {
    expect(isAckOnly(msg("👍"))).toBe(true);
    expect(isAckOnly(msg("🙏 😊!"))).toBe(true);
    expect(isAckOnly(msg("👍🏽"))).toBe(true);
    expect(isAckOnly(msg("❤️"))).toBe(true);
  });

  it.each(["ok mai gửi nhé", "dạ anh cho em hỏi", "ok, còn cái kia thì sao", "anh ơi", "cảm ơn anh nhiều lắm nhé hôm nay giúp em", "?", "1", "báo giá giúp em"])(
    "%j không phải xác nhận",
    (text) => expect(isAckOnly(msg(text))).toBe(false),
  );

  it("không có chữ (và không phải sticker/gif) không phải xác nhận", () => {
    expect(isAckOnly(msg(null))).toBe(false);
    expect(isAckOnly(msg("   "))).toBe(false);
    expect(isAckOnly(msg(null, null))).toBe(false);
  });

  it("dấu câu một mình không phải xác nhận", () => {
    expect(isAckOnly(msg("!!!"))).toBe(false);
  });
});
