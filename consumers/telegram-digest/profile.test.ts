// Bản tin sáng, chốt ngày, tổng kết tuần với profile khác Minh (spec 2026-12-17 §4).
import { describe, expect, it } from "vitest";
import type { GatewayTask, GatewayThread } from "../lib/gateway.js";
import type { OwnerProfile } from "../lib/profile.js";
import { buildEvening, classifyTasks } from "../telegram-evening/evening.js";
import { buildWeekly } from "../telegram-weekly/weekly.js";
import { buildBacklog, buildDigest, buildExtractionPrompt, digestTexts } from "./digest.js";

const HOA: OwnerProfile = { name: "Hoa", call: "chị", self: "em", alias: null };
const NOW = new Date("2026-12-17T00:00:00Z");
const OWNER = "2222";
const dm: GatewayThread = { id: "u1", type: "user", name: "Chị Lan", tags: [], member_count: null, last_message_at: "2026-12-16T10:00:00Z" };
const manual: GatewayTask = {
  id: "41", thread_id: null, thread_name: null, source: "manual", kind: "task", text: "mua ruy băng", due_date: "2026-12-17", event_start: null, event_end: null,
  status: "open", snooze_until: null, done_by: null, calendar_event_id: null, created_at: "2026-12-15T02:00:00Z", updated_at: "2026-12-15T02:00:00Z", closed_at: null,
};

describe("digest texts with another owner", () => {
  it("flag, failure line, manual source and the 'no news' scope follow the profile", () => {
    const sections = [{ tag: "tiem-hoa", title: "Tiệm hoa", types: ["group", "user"] as ("group" | "user")[] }, { tag: "si", title: "Khách sỉ", types: ["group"] as ("group" | "user")[] }];
    const texts = digestTexts(HOA, sections);
    expect(texts).toEqual({ tasksFailed: "(chưa rút được việc, chị mở Zalo xem)", awaitingFlag: "CHỜ CHỊ TRẢ LỜI", manualSource: "Chị tự thêm", scope: "Tiệm hoa, Khách sỉ và chat riêng" });
    expect(digestTexts(HOA, []).scope).toBe("chat riêng");
    expect(digestTexts(HOA, [{ title: "Bếp · chat riêng", types: ["user"] }]).scope).toBe("chat riêng");
    expect(buildDigest({ sections: [], backlog: [], autoDone: [] }, NOW, texts)).toEqual([{ text: "Zalo · T5, 17/12/2026: 24 giờ qua không có tin mới ở Tiệm hoa, Khách sỉ và chat riêng." }]);
    const lines = buildDigest({ sections: [{ title: "Chat riêng", items: [{ thread: dm, count: 2, tasks: null, awaiting: true }] }], backlog: buildBacklog([manual], NOW, new Set(), texts.manualSource), autoDone: [] }, NOW, texts);
    expect(lines.map((line) => line.text)).toEqual([
      "Zalo · việc cần làm · T5, 17/12/2026 (24 giờ qua)",
      "",
      "== Việc còn tồn ==",
      "1. mua ruy băng · Chị tự thêm · tồn 2 ngày",
      "",
      "== Chat riêng ==",
      "• Chị Lan (chat riêng · 2 tin) · CHỜ CHỊ TRẢ LỜI",
      "(chưa rút được việc, chị mở Zalo xem)",
    ]);
  });

  it("extraction prompt names the owner and labels her lines [Hoa]", () => {
    const prompt = buildExtractionPrompt({ thread: dm, messages: [
      { msg_id: "1", thread_id: "u1", sender_uid: OWNER, sender_name: "Hoa", ts: "2026-12-16T09:00:00Z", type: "webchat", text: "em gửi giá nha", recalled_at: null },
    ] }, OWNER, [], NOW, [], HOA);
    expect(prompt).toContain("Hoa là chủ hộp thư này; các dòng của chính Hoa được đánh dấu [Hoa].");
    expect(prompt).toContain('các việc MỚI HOA cần làm');
    expect(prompt).toContain("[Hoa]: em gửi giá nha");
    expect(prompt).not.toMatch(/Minh|MINH/);
  });

  it("evening: waiting title and manual source follow the call", () => {
    const classified = classifyTasks([manual], "2026-12-17", "Chị tự thêm");
    const lines = buildEvening({ today: classified.today, overdue: [], noDue: 0, waiting: [{ thread: dm, at: Date.parse("2026-12-16T10:00:00Z") }] }, new Date("2026-12-17T14:00:00Z"), HOA);
    expect(lines.map((line) => line.text)).toEqual([
      "Chốt ngày T5, 17/12/2026",
      "== Việc hạn hôm nay chưa xong ==",
      "1. mua ruy băng · Chị tự thêm",
      "== Chat riêng chờ chị trả lời ==",
      "- Chị Lan · từ T4 17:00",
    ]);
  });

  it("weekly: 'Đang chờ chị' and 'Việc chị tự thêm'", () => {
    const text = buildWeekly([{ title: "Tiệm hoa", backlog: [], waiting: ["Chị Lan · chờ 3 ngày"], quiet: null, upcoming: [] }], NOW, { backlog: ["mua ruy băng · tồn 2 ngày"], upcoming: [] }, HOA);
    expect(text).toContain("Đang chờ chị (1)\n• Chị Lan · chờ 3 ngày");
    expect(text).toContain("== Việc chị tự thêm ==");
    expect(text).not.toMatch(/\banh\b/);
  });
});
