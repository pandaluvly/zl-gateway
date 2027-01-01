// Profile khác Minh (spec 2026-12-17 §4): tên, cách gọi, nhãn [<tên>] trong prompt, cấu hình báo giá, giọng nháp chung.
import { describe, expect, it } from "vitest";
import { draftSummary, draftTexts, fallbackReason, formatDraftMessage, parseReason } from "../lib/draftMessage.js";
import type { GatewayMessage, GatewayThread } from "../lib/gateway.js";
import { DEFAULT_REPLY_STYLE, type OwnerProfile, type QuoteProfile } from "../lib/profile.js";
import { buildReplyPrompt, replyLine } from "../lib/reply.js";
import { alertReasons, buildUrgencyPrompt, formatAlert, type AlertMessage } from "./alert.js";
import { alertEventType, draftReasonOf } from "./main.js";
import { buildQuotePrompt, findQuoteCandidates, formatQuoteBrief } from "./quote.js";
import { FALLBACK_REASON, MENTION_REASON, QUOTE_TAG, TEST_REPLY_STYLE as REPLY_STYLE } from "../testing/profile.js";

const HOA: OwnerProfile = { name: "Hoa", call: "chị", self: "em", alias: null };
const QUOTE: QuoteProfile = { tag: "tiem-hoa", company: "Tiệm Hoa Mai", business: "chủ Tiệm Hoa Mai (hoa cưới, hoa sự kiện)", brief_note: null, keywords: null };
const OWNER = "2222";

const group: GatewayThread = { id: "g1", type: "group", name: "Khách cưới", tags: ["tiem-hoa"], member_count: 3, last_message_at: null };
const m = (id: string, sender: string, text: string, ts = "2026-12-13T02:50:00Z"): AlertMessage =>
  ({ msg_id: id, thread_id: "g1", sender_uid: sender, sender_name: sender === OWNER ? "Hoa" : "Khách", ts, type: "webchat", text, recalled_at: null, mentioned: false, hasRaw: false });

const PRIVATE_WORDS = /Minh|MINH|Nắng|NẮNG|\banh\b/;

describe("telegram-alert with another owner", () => {
  it("urgency prompt names the owner, labels her lines [Hoa], and never says Minh", () => {
    const prompt = buildUrgencyPrompt({ thread: group, matches: [m("2", "u", "gấp nha")] }, [m("1", OWNER, "để em xem", "2026-12-13T02:40:00Z")], OWNER, HOA);
    expect(prompt).toContain("Hoa là chủ hộp thư này; các dòng của chính Hoa được đánh dấu [Hoa].");
    expect(prompt).toContain("cần HOA xử lý");
    expect(prompt).toContain("[Hoa]: để em xem");
    expect(prompt).not.toMatch(/Minh|MINH/);
  });

  it("reasons and header use the owner's call; the event type follows the reason", () => {
    const reasons = alertReasons(HOA);
    expect(reasons).toEqual({
      mention: "nhắc tên chị trong group",
      waiting: "chờ chị trả lời hơn 3 giờ",
      mentionWaiting: "tag tên chị trong group, 3 giờ chưa thấy chị trả lời",
      keywordFallback: "có từ khoá gấp, chị mở Zalo xem",
    });
    const text = formatAlert([{ thread: group, at: Date.parse("2026-12-13T02:50:00Z"), reasons: [reasons.mention] }], { start: Date.parse("2026-12-13T02:45:00Z"), end: Date.parse("2026-12-13T03:00:00Z") }, HOA);
    expect(text).toBe("Zalo · cần chị xem ngay (09:45 – 10:00)\n• Khách cưới (group) · 09:50 · nhắc tên chị trong group");
    expect(alertEventType(reasons.mention, reasons)).toBe("alert.mention");
    expect(alertEventType(reasons.mentionWaiting, reasons)).toBe("alert.mention");
    expect(alertEventType(reasons.waiting, reasons)).toBe("alert.waiting");
    expect(alertEventType("khách cần trước trưa", reasons)).toBe("alert.urgent");
    expect(draftReasonOf({ reasons: [reasons.waiting] }, reasons)).toEqual({ kind: "waiting", text: reasons.waiting });
    // Câu của profile khác không khớp lý do của Minh và ngược lại.
    expect(draftReasonOf({ reasons: [MENTION_REASON] }, reasons)).toBeNull();
  });

  it("quote: only the profile tag, company and business sentence; no brief note when null", () => {
    const threads = new Map([[group.id, group]]);
    expect(findQuoteCandidates([m("3", "u", "xin giá hoa cưới")], threads, OWNER, "tiem-hoa")).toHaveLength(1);
    expect(findQuoteCandidates([m("3", "u", "xin giá hoa cưới")], threads, OWNER, QUOTE_TAG)).toHaveLength(0);
    const prompt = buildQuotePrompt({ thread: group, matches: [m("3", "u", "xin giá hoa cưới")] }, [], OWNER, new Date("2026-12-13T03:00:00Z"), [], { owner: HOA, quote: QUOTE });
    expect(prompt).toContain("Hoa là chủ hộp thư và là chủ Tiệm Hoa Mai (hoa cưới, hoa sự kiện).");
    expect(prompt).toContain("Các dòng của chính Hoa được đánh dấu [Hoa].");
    expect(prompt).toContain("đang hỏi TIỆM HOA MAI làm giá");
    expect(prompt).toContain("Hoa hỏi giá của người khác; Tiệm Hoa Mai đã gửi giá rồi; người trong chat không hỏi Tiệm Hoa Mai.");
    expect(prompt).not.toMatch(PRIVATE_WORDS);
    const brief = formatQuoteBrief({ quote: true, customer: "Chị Lan", need: "hoa cưới 20/12", date: null, place: null, items: [], budget: null }, group, null);
    expect(brief).toBe("Khách hỏi giá · Khách cưới\nKhách: Chị Lan\nCần: hoa cưới 20/12");
  });

  it("reply prompt with reply_style null: generic style, no abbreviations, no Minh", () => {
    const sample: GatewayMessage = { msg_id: "9", thread_id: "u1", sender_uid: OWNER, sender_name: "Hoa", ts: "2026-12-12T02:00:00Z", type: "webchat", text: "dạ em gửi chị nha", recalled_at: null };
    const prompt = buildReplyPrompt({ thread: { type: "user", name: "Chị Lan" }, context: { recent: [sample], ownerSamples: [sample] }, ownerUid: OWNER, reason: "waiting", intent: "hẹn thứ 6", owner: HOA, replyStyle: null });
    expect(prompt).toContain("Bạn soạn giúp Hoa MỘT tin nhắn Zalo để Hoa tự đọc lại rồi mới gửi.");
    expect(prompt).toContain("Người này nhắn riêng cho Hoa, đã hơn 3 giờ chưa thấy Hoa trả lời.");
    expect(prompt).toContain("Hoa đã nói ý muốn trả lời trong khối <y_chu>");
    expect(prompt).toContain("- Viết đúng chính tả, đủ chữ, không viết tắt.");
    expect(prompt).toContain(`Giọng của Hoa:\n${DEFAULT_REPLY_STYLE}`);
    expect(prompt).toContain("[Hoa]: dạ em gửi chị nha");
    expect(prompt).not.toContain(REPLY_STYLE);
    expect(prompt).not.toMatch(/Minh|Minh|ko, r, đc/);
    expect(replyLine(sample, OWNER, HOA)).toMatch(/\[Hoa\]: /);
  });

  it("reply prompt with a custom reply_style uses it verbatim, and an alias goes in brackets", () => {
    const prompt = buildReplyPrompt({ thread: { type: "group", name: "Khách cưới" }, context: { recent: [], ownerSamples: [] }, ownerUid: OWNER, reason: "mention", intent: null, owner: { ...HOA, alias: "chị Hoa Mai" }, replyStyle: "Giọng của chị Hoa: nhẹ nhàng." });
    expect(prompt).toContain("Bạn soạn giúp Hoa (chị Hoa Mai) MỘT tin nhắn Zalo");
    expect(prompt).toContain("Giọng của Hoa:\nGiọng của chị Hoa: nhẹ nhàng.");
    expect(prompt).toContain("tag tên Hoa trong group này");
    // Giọng riêng không phải của Minh: không bị ép xưng "e" hay chữ tắt của Minh.
    expect(prompt).not.toContain("ko, r, đc");
    expect(prompt).not.toContain('xưng "e"');
    expect(prompt).toContain("Chỉ viết tắt khi phần giọng bên dưới cho phép.");
  });

  it("draft message texts follow the owner's call", () => {
    expect(fallbackReason(HOA)).toBe("Nháp chờ chị duyệt");
    expect(draftTexts(HOA).sendDisabled).toBe("Nút Gửi đang tắt. Chị bấm Chép rồi gửi trên Zalo giúp em.");
    expect(draftTexts(HOA).confirmAsk).toBe("Chị xem lại rồi bấm Gửi thật");
    const draft = { id: "7", text: "dạ em gửi chị <b>", thread_name: "Chị Lan" };
    expect(formatDraftMessage(draft, "", fallbackReason(HOA))).toContain("\nNháp chờ chị duyệt\n");
    expect(parseReason("tin lạ", fallbackReason(HOA))).toBe("Nháp chờ chị duyệt");
    // summary của sự kiện: chữ thường, không escape HTML.
    expect(draftSummary(draft, "chờ chị trả lời hơn 3 giờ", FALLBACK_REASON)).toBe("Nháp trả lời · Chị Lan\nChờ chị trả lời hơn 3 giờ\n\ndạ em gửi chị <b>");
  });
});
