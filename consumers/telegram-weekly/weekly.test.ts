import { describe, expect, it } from "vitest";
import type { GatewayMessage, GatewayTask, GatewayThread } from "../lib/gateway.js";
import { buildBacklogLines, buildManualBacklogLines, buildManualUpcomingLines, buildQuietLines, buildUpcomingLines, buildWeekly, DAY_MS, EMPTY, sortWaiting, waitingCandidates, waitingEntry } from "./weekly.js";
import { MANUAL_TITLE, TEST_OWNER } from "../testing/profile.js";

const NOW = new Date("2026-12-14T00:15:00.000Z"); // T2 07:15 VN
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 60 * 60 * 1000;
const OWNER = "1111";

const thread = (id: string, type: "group" | "user", last: string | null, name: string | null = `Thread ${id}`): GatewayThread =>
  ({ id, type, name, tags: ["nang"], member_count: 3, last_message_at: last });
const message = (threadId: string, ts: string, sender: string | null): GatewayMessage =>
  ({ msg_id: "1", thread_id: threadId, sender_uid: sender, sender_name: null, ts, type: "webchat", text: "BÍ-MẬT", recalled_at: null });
const task = (id: string, over: Partial<GatewayTask> = {}): GatewayTask => ({
  id, thread_id: "g1", thread_name: "Nhóm A", source: "zalo", kind: "task", text: `việc ${id}`, due_date: null, event_start: null, event_end: null, status: "open",
  snooze_until: null, done_by: null, calendar_event_id: null, created_at: "2026-12-10T03:00:00.000Z", updated_at: "2026-12-10T03:00:00.000Z", closed_at: null, ...over,
});

describe("waiting on Minh: 48 hour and 30 day edges", () => {
  const candidates = (last: string | null) => waitingCandidates([thread("u1", "user", last)], NOW).length;

  it("exactly 48 h counts, 1 minute less does not; exactly 30 days counts, 1 minute more does not", () => {
    expect(candidates(ago(48 * HOUR))).toBe(1);
    expect(candidates(ago(48 * HOUR - 60_000))).toBe(0);
    expect(candidates(ago(30 * DAY_MS))).toBe(1);
    expect(candidates(ago(30 * DAY_MS + 60_000))).toBe(0);
    expect(candidates(null)).toBe(0);
    expect(candidates("không phải ngày")).toBe(0);
  });

  it("groups are never 'waiting'", () => {
    expect(waitingCandidates([thread("g1", "group", ago(3 * DAY_MS))], NOW)).toEqual([]);
  });

  it("reads the last message itself: Minh's own last message, or one inside 48 h, is not waiting", () => {
    const t = thread("u1", "user", ago(3 * DAY_MS));
    expect(waitingEntry(t, message("u1", ago(3 * DAY_MS), "999"), OWNER, NOW)).toEqual({ line: "Thread u1 · chờ 3 ngày", days: 3 });
    expect(waitingEntry(t, message("u1", ago(3 * DAY_MS), OWNER), OWNER, NOW)).toBeNull();
    expect(waitingEntry(t, message("u1", ago(48 * HOUR), "999"), OWNER, NOW)).toEqual({ line: "Thread u1 · chờ 2 ngày", days: 2 });
    expect(waitingEntry(t, message("u1", ago(48 * HOUR - 1), "999"), OWNER, NOW)).toBeNull();
    expect(waitingEntry(t, message("u1", ago(30 * DAY_MS + 1), "999"), OWNER, NOW)).toBeNull();
    expect(waitingEntry(t, null, OWNER, NOW)).toBeNull();
    expect(waitingEntry(t, { ...message("u1", ago(3 * DAY_MS), "999"), type: "chat.recommended", attachment: { action: "recommened.calltime" } }, OWNER, NOW)).toBeNull();
    // Người gửi không rõ (null) vẫn là "người kia".
    expect(waitingEntry(t, message("u1", ago(3 * DAY_MS), null), OWNER, NOW)).not.toBeNull();
  });

  it("longest wait first, then by name", () => {
    expect(sortWaiting([{ line: "B · chờ 3 ngày", days: 3 }, { line: "A · chờ 3 ngày", days: 3 }, { line: "C · chờ 9 ngày", days: 9 }])).toEqual(["C · chờ 9 ngày", "A · chờ 3 ngày", "B · chờ 3 ngày"]);
  });
});

describe("quiet groups: 5 day and 60 day edges", () => {
  const lines = (last: string | null, type: "group" | "user" = "group") => buildQuietLines([thread("g1", type, last, "Nhóm A")], NOW);

  it("exactly 5 days counts, 1 minute less does not; exactly 60 days counts, 1 minute more does not", () => {
    expect(lines(ago(5 * DAY_MS))).toEqual(["Nhóm A · im 5 ngày"]);
    expect(lines(ago(5 * DAY_MS - 60_000))).toEqual([]);
    expect(lines(ago(60 * DAY_MS))).toEqual(["Nhóm A · im 60 ngày"]);
    expect(lines(ago(60 * DAY_MS + 60_000))).toEqual([]);
    expect(lines(null)).toEqual([]);
    expect(lines(ago(9 * DAY_MS), "user")).toEqual([]);
  });

  it("quietest first, unnamed groups get a placeholder", () => {
    const out = buildQuietLines([thread("g1", "group", ago(6 * DAY_MS), "B"), thread("g2", "group", ago(20 * DAY_MS), "A"), thread("g3", "group", ago(6 * DAY_MS), null)], NOW);
    expect(out).toEqual(["A · im 20 ngày", "(chưa đặt tên) · im 6 ngày", "B · im 6 ngày"]);
  });
});

describe("backlog", () => {
  const ids = new Set(["g1"]);

  it("lists open and snoozed tasks of the section's threads, oldest first, with calendar-day age", () => {
    const out = buildBacklogLines([
      task("1", { created_at: "2026-12-13T03:00:00.000Z" }),
      task("2", { created_at: "2026-12-01T03:00:00.000Z", status: "snoozed", snooze_until: "2026-12-20" }),
      task("3", { created_at: "2026-12-12T03:00:00.000Z", thread_id: "other" }),
      task("4", { status: "done" }),
      task("5", { status: "dismissed" }),
      task("6", { kind: "event" }),
      task("7", { created_at: "2026-12-13T17:30:00.000Z", text: "  nhiều   khoảng\ntrắng " }),
    ], ids, NOW);
    // 14/12 VN: việc 7 tạo 00:30 ngày 14 VN ⇒ tồn 0 ngày.
    expect(out).toEqual(["việc 2 · Nhóm A · tồn 13 ngày", "việc 1 · Nhóm A · tồn 1 ngày", "nhiều khoảng trắng · Nhóm A · tồn 0 ngày"]);
  });

  it("does not repeat a task id", () => {
    expect(buildBacklogLines([task("1"), task("1")], ids, NOW)).toHaveLength(1);
  });
});

describe("next week's calendar: [now, now + 7 days]", () => {
  const ids = new Set(["g1"]);
  const event = (id: string, start: string | null, over: Partial<GatewayTask> = {}): GatewayTask =>
    task(id, { kind: "event", text: `hẹn ${id}`, event_start: start, ...over });

  it("lists created events plainly and open ones with '(chưa tạo lịch)', earliest first", () => {
    const out = buildUpcomingLines([
      event("2", "2026-12-18T08:30:00.000Z", { status: "open" }),
      event("1", "2026-12-17T02:00:00.000Z", { status: "done", calendar_event_id: "gtabc" }),
    ], ids, NOW);
    expect(out).toEqual(["T5, 17/12 09:00 · hẹn 1", "T6, 18/12 15:30 · hẹn 2 (chưa tạo lịch)"]);
  });

  it("edges: now counts, 1 ms before does not; now + 7 days counts, 1 ms after does not", () => {
    const at = (ms: number) => buildUpcomingLines([event("1", new Date(NOW.getTime() + ms).toISOString(), { status: "open" })], ids, NOW).length;
    expect(at(0)).toBe(1);
    expect(at(-1)).toBe(0);
    expect(at(7 * DAY_MS)).toBe(1);
    expect(at(7 * DAY_MS + 1)).toBe(0);
  });

  it("skips done-without-calendar, dismissed, snoozed, tasks, other threads and events without a time", () => {
    const out = buildUpcomingLines([
      event("1", "2026-12-16T02:00:00.000Z", { status: "done", calendar_event_id: null }),
      event("2", "2026-12-16T02:00:00.000Z", { status: "dismissed" }),
      event("3", "2026-12-16T02:00:00.000Z", { status: "snoozed" }),
      event("4", "2026-12-16T02:00:00.000Z", { kind: "task" }),
      event("5", "2026-12-16T02:00:00.000Z", { thread_id: "other" }),
      event("6", null),
      event("7", "không phải ngày"),
    ], ids, NOW);
    expect(out).toEqual([]);
  });
});

describe("buildWeekly", () => {
  it("has the title, both sections, four parts each, and 'Không có.' for empty parts", () => {
    const text = buildWeekly([
      { title: "Nắng", backlog: [], waiting: [], quiet: [], upcoming: [] },
      { title: "Bếp", backlog: ["a · b · tồn 1 ngày"], waiting: [], quiet: [], upcoming: [] },
    ], NOW, { backlog: [], upcoming: [] }, TEST_OWNER);
    expect(text.split("\n")[0]).toBe("Zalo · tổng kết tuần · T2, 14/12/2026");
    expect(text).toContain("== Nắng ==");
    expect(text).toContain("== Bếp ==");
    expect(text.split("\n").filter((line) => line === EMPTY)).toHaveLength(7);
    expect(text).toContain("• a · b · tồn 1 ngày");
    for (const heading of ["Việc còn tồn (1)", "Đang chờ anh (0)", "Group im quá 5 ngày (0)", "Lịch tuần tới (0)"]) expect(text).toContain(heading);
  });

  it("caps backlog at 20, waiting at 15 and quiet at 15 with a '+N … nữa' line; the heading keeps the full count", () => {
    const many = (n: number, label: string) => Array.from({ length: n }, (_, i) => `${label}${i}`);
    const text = buildWeekly([{ title: "Nắng", backlog: many(25, "v"), waiting: many(16, "w"), quiet: many(18, "q"), upcoming: many(30, "h") }], NOW, { backlog: [], upcoming: [] }, TEST_OWNER);
    expect(text).toContain("Việc còn tồn (25)");
    expect(text.split("\n").filter((l) => l.startsWith("• v"))).toHaveLength(20);
    expect(text).toContain("+5 việc nữa");
    expect(text.split("\n").filter((l) => l.startsWith("• w"))).toHaveLength(15);
    expect(text).toContain("+1 cuộc chat nữa");
    expect(text.split("\n").filter((l) => l.startsWith("• q"))).toHaveLength(15);
    expect(text).toContain("+3 group nữa");
    // Lịch tuần tới không cắt.
    expect(text.split("\n").filter((l) => l.startsWith("• h"))).toHaveLength(30);
  });
});

describe("việc anh tự thêm (manual)", () => {
  const manual = (id: string, over: Partial<GatewayTask> = {}): GatewayTask => task(id, { thread_id: null, thread_name: null, source: "manual", ...over });
  const eventAt = (id: string, start: string, over: Partial<GatewayTask> = {}): GatewayTask => manual(id, { kind: "event", event_start: start, event_end: start, ...over });

  it("backlog: open and snoozed manual tasks only, oldest first, '<chữ> · tồn k ngày' with no source name", () => {
    const lines = buildManualBacklogLines([
      manual("1", { text: "gọi anh Bình", created_at: "2026-12-12T03:00:00.000Z" }),
      manual("2", { text: "gửi hợp đồng", created_at: "2026-12-01T03:00:00.000Z", status: "snoozed", snooze_until: "2026-12-20" }),
      manual("3", { status: "done" }),
      manual("4", { status: "dismissed" }),
      manual("5", { kind: "event", event_start: "2026-12-16T02:00:00.000Z" }),
      task("6"), // việc Zalo có thread: thuộc mảng của nó, không vào đây
      task("7", { source: "manual" }), // source manual nhưng có thread (không xảy ra): bỏ cho chắc
    ], NOW);
    expect(lines).toEqual(["gửi hợp đồng · tồn 13 ngày", "gọi anh Bình · tồn 2 ngày"]);
  });

  it("the Zalo sections never pick up a manual task or event", () => {
    const ids = new Set(["g1"]);
    expect(buildBacklogLines([manual("1")], ids, NOW)).toEqual([]);
    expect(buildUpcomingLines([eventAt("2", "2026-12-16T02:00:00.000Z")], ids, NOW)).toEqual([]);
  });

  it("upcoming: manual events in the next 7 days, same lines as the sections; created ones plain, open ones '(chưa tạo lịch)'", () => {
    const lines = buildManualUpcomingLines([
      eventAt("1", "2026-12-18T07:00:00.000Z", { text: "họp ALPHA" }),
      eventAt("2", "2026-12-16T02:00:00.000Z", { text: "gặp anh Bình", status: "done", calendar_event_id: "gt1" }),
      eventAt("3", "2026-12-13T02:00:00.000Z", { text: "đã qua" }),
      eventAt("4", "2026-12-22T02:00:00.000Z", { text: "quá xa" }),
      eventAt("5", "2026-12-17T02:00:00.000Z", { text: "đã bỏ", status: "dismissed" }),
      task("6", { kind: "event", event_start: "2026-12-16T02:00:00.000Z" }), // sự kiện của thread Zalo
    ], NOW);
    expect(lines).toEqual(["T4, 16/12 09:00 · gặp anh Bình", "T6, 18/12 14:00 · họp ALPHA (chưa tạo lịch)"]);
  });

  it("buildWeekly puts the manual block after the sections; it is left out when empty", () => {
    const sections = [{ title: "Nắng", backlog: [], waiting: [], quiet: [], upcoming: [] }, { title: "Bếp", backlog: [], waiting: [], quiet: [], upcoming: [] }];
    expect(buildWeekly(sections, NOW, { backlog: [], upcoming: [] }, TEST_OWNER)).not.toContain(MANUAL_TITLE);
    expect(buildWeekly(sections, NOW, { backlog: [], upcoming: [] }, TEST_OWNER)).not.toContain(MANUAL_TITLE);
    const text = buildWeekly(sections, NOW, { backlog: ["gọi anh Bình · tồn 2 ngày"], upcoming: ["T6, 18/12 14:00 · họp ALPHA"] }, TEST_OWNER);
    expect(MANUAL_TITLE).toBe("Việc anh tự thêm");
    expect(text.indexOf("== Bếp ==")).toBeLessThan(text.indexOf(`== ${MANUAL_TITLE} ==`));
    const manualPart = text.slice(text.indexOf(`== ${MANUAL_TITLE} ==`));
    expect(manualPart).toContain("Việc còn tồn (1)\n• gọi anh Bình · tồn 2 ngày");
    expect(manualPart).toContain("Lịch tuần tới (1)\n• T6, 18/12 14:00 · họp ALPHA");
    expect(manualPart).not.toContain("Đang chờ anh");
    expect(manualPart).not.toContain("Group im");
  });

  it("caps the manual backlog at 20 lines and says how many are left", () => {
    const backlog = Array.from({ length: 23 }, (_, i) => `việc ${i} · tồn 1 ngày`);
    const text = buildWeekly([], NOW, { backlog, upcoming: [] }, TEST_OWNER);
    expect(text).toContain("Việc còn tồn (23)");
    expect(text.split("\n").filter((line) => line.startsWith("• việc "))).toHaveLength(20);
    expect(text).toContain("+3 việc nữa");
  });
});
