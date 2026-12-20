// Bot với profile khác Minh (spec 2026-12-17 §4): xưng hô trong chữ gửi Telegram, tên và nhãn [<tên>] trong prompt.
import { describe, expect, it } from "vitest";
import type { OwnerProfile } from "../lib/profile.js";
import { buildAddTaskPrompt } from "./addTask.js";
import { botTexts, buildAnswerPrompt, buildPlanPrompt, type FoundMessage } from "./ask.js";
import { buttonAnswers } from "./main.js";
import { buildPersonPrompt, formatPersonList } from "./person.js";
import { askedReason, formatPickList, intentLine, parseIntentLine, replyTexts } from "./reply.js";
import { REPLY, TEST_OWNER } from "../testing/profile.js";

const HOA: OwnerProfile = { name: "Hoa", call: "chị", self: "em", alias: null };
const NOW = new Date("2026-12-17T03:00:00Z");
const OWNER = "2222";
const found: FoundMessage[] = [
  { msgId: "1", threadId: "t1", ts: Date.parse("2026-12-16T03:00:00Z"), sender: "Hoa", senderUid: OWNER, text: "dạ em gửi" },
  { msgId: "2", threadId: "t1", ts: Date.parse("2026-12-16T04:00:00Z"), sender: "Khách", senderUid: "9", text: "cảm ơn em" },
];
const names = new Map([["t1", "Chị Lan"]]);

/** Chữ gọi chủ hộp thư kiểu Minh ("anh" đứng riêng, không tính ví dụ "anh Bình", "anh Tâm"). */
const callsAnh = (text: string): boolean => /(^|[\s(,:|])[Aa]nh(?![\s]+(Bình|Tâm))(?=[\s.,:)?]|$)/u.test(text);

describe("telegram-bot with another owner", () => {
  it("every bot text uses the profile's self and call", () => {
    const texts = botTexts(HOA);
    expect(texts.stale).toBe("Câu này em nhận trễ, chị hỏi lại giúp em");
    expect(texts.tooManyPeople).toBe("Chị gõ tên đầy đủ hơn giúp em.");
    expect(texts.help.split("\n")[0]).toBe("Chị nhắn em một câu hỏi về tin Zalo, em tìm trong các tin em đọc được rồi trả lời ở đây, khoảng 10–60 giây.");
    expect(texts.help).toContain("/tl <tên chat hoặc người> | <ý chị muốn nói>: em soạn nháp trả lời theo giọng chị.");
    for (const value of Object.values(texts)) expect(callsAnh(value), value).toBe(false);
    for (const value of Object.values(buttonAnswers(HOA))) expect(callsAnh(value), value).toBe(false);
    expect(buttonAnswers(HOA).failed).toBe("Chưa làm được, chị bấm lại sau");
    // Minh: y như trước.
    expect(REPLY.stale).toBe("Câu này em nhận trễ, anh hỏi lại giúp em");
    expect(callsAnh(REPLY.stale)).toBe(true);
  });

  it("another self and call (cháu, cô) also flow through", () => {
    const texts = botTexts({ name: "Cô Mai", call: "cô", self: "cháu", alias: null });
    expect(texts.searching).toBe("Cháu đang tìm…");
    expect(texts.addFailed).toBe("Cháu chưa lưu được việc này, cô gõ lại sau");
    expect(replyTexts({ name: "Cô Mai", call: "cô", self: "cháu", alias: null }).pickHead(3)).toBe("Cháu thấy 3 cuộc chat khớp, cô chọn một:");
  });

  it("/tl texts, intent line round trip and asked reason", () => {
    expect(replyTexts(HOA).noThread).toBe("Em không thấy cuộc chat nào tên này trong các chat em đọc được.");
    expect(intentLine(HOA)).toBe("Ý chị:");
    const list = formatPickList([
      { id: "1", type: "user", name: "Chị Lan", tags: [], member_count: null, last_message_at: null },
      { id: "2", type: "user", name: "Chị Lan B", tags: [], member_count: null, last_message_at: null },
    ], "hẹn thứ 6", HOA);
    expect(list.text).toBe("Em thấy 2 cuộc chat khớp, chị chọn một:\nÝ chị: hẹn thứ 6");
    expect(parseIntentLine(list.text, HOA)).toBe("hẹn thứ 6");
    expect(parseIntentLine(list.text, TEST_OWNER)).toBeNull();
    expect(askedReason(null, HOA)).toBe("Chị nhờ em soạn");
    expect(askedReason("gửi giá", HOA)).toBe("Theo ý chị: gửi giá");
  });

  it("prompts name the owner and label her lines [Hoa]", () => {
    const plan = buildPlanPrompt("giá hoa cưới", NOW, HOA);
    expect(plan.split("\n")[0]).toBe("Hoa hỏi về tin Zalo của mình. Việc của bạn: chọn từ khoá để tìm các tin liên quan trong kho tin Zalo (giờ Việt Nam).");
    const answer = buildAnswerPrompt("giá hoa cưới", found, names, OWNER, NOW, HOA);
    expect(answer).toContain("Hoa là chủ hộp thư này; các dòng của chính Hoa được đánh dấu [Hoa].");
    expect(answer).toContain("[Chị Lan] 16/12/2026 10:00 [Hoa]: dạ em gửi");
    const add = buildAddTaskPrompt("gọi chị Lan", NOW, HOA);
    expect(add).toContain("Hoa nhắn bot một việc cần làm.");
    expect(add).toContain("mà Hoa cần có mặt");
    const person = buildPersonPrompt({ uid: "9", display_name: "Lan", zalo_name: null, aliases: [] }, found, names, OWNER, [], NOW, HOA);
    expect(person).toContain('Viết bằng tiếng Việt, xưng "em", gọi Hoa là "chị"');
    expect(person).toContain("Chị đã hứa: việc Hoa đã nhận làm hoặc đã hẹn với người này.");
    for (const prompt of [plan, answer, add, person]) expect(prompt).not.toMatch(/Minh|MINH/);
    const people = [{ uid: "9", display_name: "Lan", zalo_name: null, aliases: [] }, { uid: "8", display_name: "Lan B", zalo_name: null, aliases: [] }];
    expect(formatPersonList(people, false, HOA, botTexts(HOA))).toBe("Em thấy 2 người khớp:\n- Lan\n- Lan B\nChị gõ tên đầy đủ hơn giúp em.");
  });
});
