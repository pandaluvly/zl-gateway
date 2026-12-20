import { describe, expect, it } from "vitest";
import type { GatewayMessage, GatewayTask, GatewayThread } from "../lib/gateway.js";
import { buildEvening, classifyTasks, isWaitingChat, MAX_TASKS_PER_SECTION, MAX_WAITING_CHATS, OVERDUE_TITLE, recentPrivateThreads, sortWaiting, TODAY_TITLE, type EveningTask, type WaitingChat } from "./evening.js";
import { MANUAL_SOURCE_NAME, TEST_OWNER, WAITING_TITLE } from "../testing/profile.js";

const OWNER = "1111";
const NOW = new Date("2026-12-15T14:00:30.000Z"); // 21:00 VN, T3 15/12/2026
const TODAY = "2026-12-15";

let seq = 1;
const task = (over: Partial<GatewayTask> = {}): GatewayTask => {
  const id = over.id ?? String(seq++);
  return {
    id, thread_id: "g1", thread_name: "Nhóm Một", source: "zalo", kind: "task", text: `việc ${id}`, due_date: null, event_start: null, event_end: null,
    status: "open", snooze_until: null, done_by: null, calendar_event_id: null, created_at: "2026-12-10T03:00:00.000Z", updated_at: "2026-12-10T03:00:00.000Z", closed_at: null, ...over,
  };
};
const thread = (id: string, name: string | null, type = "user", last: string | null = null): GatewayThread =>
  ({ id, type, name, tags: ["nang"], member_count: null, last_message_at: last });
const message = (over: Partial<GatewayMessage> = {}): GatewayMessage => ({
  msg_id: "m1", thread_id: "u1", sender_uid: "2222", sender_name: "Khách", ts: "2026-12-15T10:00:00.000Z", type: "webchat", text: "anh ơi", recalled_at: null, ...over,
});

describe("classifyTasks", () => {
  it("splits open by due_date and snoozed by snooze_until: today, overdue, no due; future is dropped", () => {
    const c = classifyTasks([
      task({ id: "1", due_date: "2026-12-15" }),
      task({ id: "2", due_date: "2026-12-13" }),
      task({ id: "3", due_date: null }),
      task({ id: "4", due_date: "2026-12-16" }),
      task({ id: "5", status: "snoozed", snooze_until: "2026-12-15" }),
      task({ id: "6", status: "snoozed", snooze_until: "2026-12-14" }),
      task({ id: "7", status: "snoozed", snooze_until: "2026-12-16" }),
      task({ id: "8", status: "snoozed", snooze_until: null }),
    ], TODAY, MANUAL_SOURCE_NAME);
    expect(c.today.map((t) => t.id)).toEqual(["1", "5"]);
    expect(c.overdue.map((t) => t.id)).toEqual(["2", "6"]); // hạn cũ nhất trước
    expect(c.noDue).toBe(2); // 3 và 8
  });

  it("ignores done, dismissed, events, bad ids and duplicate ids", () => {
    const c = classifyTasks([
      task({ id: "1", status: "done", due_date: "2026-12-15" }),
      task({ id: "2", status: "dismissed", due_date: "2026-12-15" }),
      task({ id: "3", kind: "event", due_date: "2026-12-15" }),
      task({ id: "abc", due_date: "2026-12-15" }),
      task({ id: "4", due_date: "2026-12-15" }),
      task({ id: "4", due_date: "2026-12-15" }),
    ], TODAY, MANUAL_SOURCE_NAME);
    expect(c.today.map((t) => t.id)).toEqual(["4"]);
    expect(c.overdue).toEqual([]);
    expect(c.noDue).toBe(0);
  });

  it("an unparseable due date counts as no due; source is the thread name or 'Anh tự thêm'", () => {
    const c = classifyTasks([
      task({ id: "1", due_date: "2026-02-30" }),
      task({ id: "2", due_date: TODAY, thread_id: null, thread_name: null, source: "manual", text: "  tự   thêm  " }),
      task({ id: "3", due_date: TODAY, thread_name: null }),
    ], TODAY, MANUAL_SOURCE_NAME);
    expect(c.noDue).toBe(1);
    expect(c.today.map((t) => [t.id, t.text, t.source])).toEqual([["2", "tự thêm", "Anh tự thêm"], ["3", "việc 3", "(chưa có tên)"]]);
  });

  it("orders today's tasks by creation time, then id", () => {
    const c = classifyTasks([
      task({ id: "9", due_date: TODAY, created_at: "2026-12-11T00:00:00Z" }),
      task({ id: "10", due_date: TODAY, created_at: "2026-12-10T00:00:00Z" }),
      task({ id: "8", due_date: TODAY, created_at: "2026-12-10T00:00:00Z" }),
    ], TODAY, MANUAL_SOURCE_NAME);
    expect(c.today.map((t) => t.id)).toEqual(["8", "10", "9"]);
  });
});

describe("recentPrivateThreads + isWaitingChat", () => {
  it("keeps private chats whose last message is within 72 hours, merged without duplicates", () => {
    const list = recentPrivateThreads([
      [thread("u1", "A", "user", "2026-12-15T10:00:00Z"), thread("u2", "B", "user", "2026-12-12T14:00:30Z"), thread("u3", "C", "user", "2026-12-12T14:00:29Z"), thread("g1", "G", "group", "2026-12-15T10:00:00Z")],
      [thread("u1", "A", "user", "2026-12-15T10:00:00Z"), thread("u4", "D", "user", null), thread("u5", "E", "user", "2026-12-16T00:00:00Z")],
    ], NOW);
    expect(list.map((t) => t.id)).toEqual(["u1", "u2"]);
  });

  it("is waiting when the last message is from someone else and is not just an acknowledgement", () => {
    expect(isWaitingChat(message(), OWNER)).toBe(true);
    expect(isWaitingChat(message({ type: "chat.voice", text: null }), OWNER)).toBe(true);
    expect(isWaitingChat(message({ sender_uid: OWNER }), OWNER)).toBe(false);
    expect(isWaitingChat(message({ text: "Ok ạ!" }), OWNER)).toBe(false);
    expect(isWaitingChat(message({ text: null, type: "chat.sticker" }), OWNER)).toBe(false);
    expect(isWaitingChat(message({ text: "👍" }), OWNER)).toBe(false);
    expect(isWaitingChat(message({ text: "ok mai gửi nhé" }), OWNER)).toBe(true);
    expect(isWaitingChat(null, OWNER)).toBe(false);
  });
});

const item = (id: string, text: string, day = TODAY, source = "Nhóm Một"): EveningTask => ({ id, text, source, day, createdAt: 0 });
const waitingChat = (id: string, name: string, iso: string): WaitingChat => ({ thread: thread(id, name), at: Date.parse(iso) });

describe("buildEvening", () => {
  it("builds the three sections with continuous numbering, today's time and an earlier day with weekday", () => {
    const lines = buildEvening({
      today: [item("10", "Gửi hợp đồng")],
      overdue: [item("11", "Chốt lịch khảo sát", "2026-12-13", "Anh tự thêm")],
      noDue: 3,
      waiting: [waitingChat("u1", "Khách Một", "2026-12-14T07:05:00Z"), waitingChat("u2", "Khách Hai", "2026-12-15T11:40:00Z")],
    }, NOW, TEST_OWNER);
    expect(lines.map((l) => l.text)).toEqual([
      "Chốt ngày T3, 15/12/2026",
      TODAY_TITLE,
      "1. Gửi hợp đồng · Nhóm Một",
      OVERDUE_TITLE,
      "2. Chốt lịch khảo sát · Anh tự thêm · hạn 13/12",
      WAITING_TITLE,
      "- Khách Một · từ T2 14:05",
      "- Khách Hai · từ 18:40",
      "Còn 3 việc chưa có hạn, xem ở bản tin sáng.",
    ]);
    expect(lines.filter((l) => l.item).map((l) => l.item)).toEqual([{ n: 1, id: "10" }, { n: 2, id: "11" }]);
  });

  it("drops empty sections with their titles, and the no-due line when N = 0", () => {
    const only = (input: Partial<Parameters<typeof buildEvening>[0]>) => buildEvening({ today: [], overdue: [], noDue: 0, waiting: [], ...input }, NOW, TEST_OWNER).map((l) => l.text);
    expect(only({ overdue: [item("1", "a", "2026-12-01")] })).toEqual(["Chốt ngày T3, 15/12/2026", OVERDUE_TITLE, "1. a · Nhóm Một · hạn 01/12"]);
    expect(only({ waiting: [waitingChat("u1", "Khách", "2026-12-15T11:40:00Z")] })).toEqual(["Chốt ngày T3, 15/12/2026", WAITING_TITLE, "- Khách · từ 18:40"]);
  });

  it("returns nothing when all three sections are empty, even with tasks that have no due date", () => {
    expect(buildEvening({ today: [], overdue: [], noDue: 5, waiting: [] }, NOW, TEST_OWNER)).toEqual([]);
  });

  it("writes the year of an overdue date only when it is not the current year", () => {
    const lines = buildEvening({ today: [], overdue: [item("1", "a", "2025-12-30")], noDue: 0, waiting: [] }, NOW, TEST_OWNER).map((l) => l.text);
    expect(lines.at(-1)).toBe("1. a · Nhóm Một · hạn 30/12/2025");
  });

  it("caps each task section at 20 and the waiting list at 15, with an overflow line", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => item(String(100 + i), `việc ${i}`));
    const chats = Array.from({ length: 17 }, (_, i) => waitingChat(`u${i}`, `Chat ${i}`, "2026-12-15T10:00:00Z"));
    const lines = buildEvening({ today: many(23), overdue: many(MAX_TASKS_PER_SECTION), noDue: 0, waiting: chats }, NOW, TEST_OWNER).map((l) => l.text);
    expect(lines.filter((l) => /^\d+\. /.test(l))).toHaveLength(40);
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(MAX_WAITING_CHATS);
    expect(lines.filter((l) => l.startsWith("… và "))).toEqual(["… và 3 mục nữa", "… và 2 mục nữa"]);
    expect(lines[lines.indexOf(TODAY_TITLE) + 21]).toBe("… và 3 mục nữa");
  });
});

describe("sortWaiting", () => {
  it("longest waiting first", () => {
    const sorted = sortWaiting([waitingChat("u2", "B", "2026-12-15T10:00:00Z"), waitingChat("u1", "A", "2026-12-14T10:00:00Z")]);
    expect(sorted.map((c) => c.thread.id)).toEqual(["u1", "u2"]);
  });
});
