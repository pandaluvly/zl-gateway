import { describe, expect, it } from "vitest";
import { isUpcoming, normalizeForFingerprint, parseExtraction, taskFingerprint } from "./extract.js";

const json = (value: unknown): string => JSON.stringify(value);
const EMPTY = { tasks: [], events: [], done: [] };

describe("parseExtraction", () => {
  it("reads a valid block: tasks with due dates, events with local VN times, done ids", () => {
    const result = parseExtraction(json({
      tasks: [{ text: "Gửi báo giá cho chị Hoa", due_date: "2026-12-18" }, { text: "Trả lời khách về hợp đồng", due_date: null }, { text: "Gọi lại anh Ba" }],
      events: [{ title: "Khảo sát mặt bằng", start: "2026-12-18T09:00", end: "2026-12-18T11:30" }],
      done: ["12", "15"],
    }));
    expect(result?.tasks).toEqual([
      { text: "Gửi báo giá cho chị Hoa", dueDate: "2026-12-18" },
      { text: "Trả lời khách về hợp đồng", dueDate: null },
      { text: "Gọi lại anh Ba", dueDate: null },
    ]);
    expect(result?.events).toHaveLength(1);
    expect(result?.events[0]?.title).toBe("Khảo sát mặt bằng");
    expect(result?.events[0]?.start.toISOString()).toBe("2026-12-18T02:00:00.000Z");
    expect(result?.events[0]?.end.toISOString()).toBe("2026-12-18T04:30:00.000Z");
    expect(result?.done).toEqual(["12", "15"]);
  });

  it("accepts a block wrapped in a ```json fence (and a bare fence), nothing else around it", () => {
    const body = json({ tasks: [{ text: "Việc A" }], events: [], done: [] });
    expect(parseExtraction(`\`\`\`json\n${body}\n\`\`\``)?.tasks).toHaveLength(1);
    expect(parseExtraction(`  \`\`\`\n${body}\n\`\`\`  \n`)?.tasks).toHaveLength(1);
    expect(parseExtraction(`\`\`\`JSON\r\n${body}\r\n\`\`\``)?.tasks).toHaveLength(1);
    expect(parseExtraction(`Đây là kết quả:\n${body}`)).toBeNull();
    expect(parseExtraction(`\`\`\`json\n${body}\n\`\`\`\nGhi chú thêm`)).toBeNull();
  });

  it("returns null for failures and anything that is not the agreed block", () => {
    for (const bad of [
      null, "", "   ", "KHÔNG CÓ VIỆC", "- một việc\n- hai việc", "{", "{\"tasks\":", "[]", "null", "42", "\"chuỗi\"", "{}",
      json({ tasks: [] }), json({ tasks: [], events: [] }), json({ tasks: "x", events: [], done: [] }), json({ tasks: [], events: [], done: [1, 2] }),
      json({ tasks: [{ text: 5 }], events: [], done: [] }), json({ tasks: [{ due_date: "2026-12-18" }], events: [], done: [] }),
      json({ tasks: [], events: [{ title: "x" }], done: [] }), json({ tasks: [null], events: [], done: [] }),
    ]) expect(parseExtraction(bad), String(bad)).toBeNull();
    expect(parseExtraction(json(EMPTY))).toEqual({ tasks: [], events: [], done: [] });
  });

  it("keeps at most 5 tasks and 3 events, and cuts text at 160 and titles at 120 code points", () => {
    const tasks = Array.from({ length: 8 }, (_, i) => ({ text: `việc số ${i}` }));
    const events = Array.from({ length: 6 }, (_, i) => ({ title: `hẹn ${i}`, start: `2026-12-2${i}T09:00`, end: null }));
    const result = parseExtraction(json({ tasks, events, done: [] }));
    expect(result?.tasks.map((t) => t.text)).toEqual(["việc số 0", "việc số 1", "việc số 2", "việc số 3", "việc số 4"]);
    expect(result?.events.map((e) => e.title)).toEqual(["hẹn 0", "hẹn 1", "hẹn 2"]);
    const long = parseExtraction(json({ tasks: [{ text: "a".repeat(300) }, { text: "😀".repeat(300) }], events: [{ title: "b".repeat(300), start: "2026-12-18T09:00" }], done: [] }));
    expect([...(long?.tasks[0]?.text ?? "")]).toHaveLength(160);
    expect([...(long?.tasks[1]?.text ?? "")]).toHaveLength(160);
    expect([...(long?.events[0]?.title ?? "")]).toHaveLength(120);
  });

  it("collapses whitespace, drops blank and repeated tasks and blank done ids", () => {
    const result = parseExtraction(json({
      tasks: [{ text: "  gửi \n báo   giá  " }, { text: "   " }, { text: "Gửi báo giá." }, { text: "việc khác" }],
      events: [{ title: "  ", start: "2026-12-18T09:00" }],
      done: ["7", " 7 ", "", "  "],
    }));
    expect(result?.tasks.map((t) => t.text)).toEqual(["gửi báo giá", "việc khác"]);
    expect(result?.events).toEqual([]);
    expect(result?.done).toEqual(["7"]);
  });

  it("drops a bad due date to null without losing the task", () => {
    const result = parseExtraction(json({ tasks: [{ text: "a", due_date: "2026-02-30" }, { text: "b", due_date: "thứ 5" }, { text: "c", due_date: "2026-12-18" }], events: [], done: [] }));
    expect(result?.tasks.map((t) => t.dueDate)).toEqual([null, null, "2026-12-18"]);
  });

  it("drops events with an unreadable start (including ones with a timezone) and keeps the rest", () => {
    const result = parseExtraction(json({
      tasks: [],
      events: [
        { title: "không giờ", start: "2026-12-18" },
        { title: "có Z", start: "2026-12-18T09:00:00Z" },
        { title: "ngày sai", start: "2026-02-30T09:00" },
        { title: "giờ sai", start: "2026-12-18T25:00" },
        { title: "tốt", start: "2026-12-18T14:00:00" },
      ],
      done: [],
    }));
    expect(result?.events.map((e) => e.title)).toEqual(["tốt"]);
  });

  it("defaults the end to start + 1 hour when it is missing, null, unreadable, or not after the start", () => {
    const cases = [undefined, null, "sau bữa trưa", "2026-12-18T09:00", "2026-12-18T08:00"];
    const result = parseExtraction(json({ tasks: [], events: cases.map((end) => ({ title: "h", start: "2026-12-18T09:00", ...(end === undefined ? {} : { end }) })), done: [] }));
    // chỉ 3 hẹn đầu được giữ
    expect(result?.events).toHaveLength(3);
    for (const event of result?.events ?? []) expect(event.end.getTime() - event.start.getTime()).toBe(60 * 60 * 1000);
    const later = parseExtraction(json({ tasks: [], events: [{ title: "h", start: "2026-12-18T22:00", end: "2026-12-19T01:00" }], done: [] }));
    expect(later?.events[0]?.end.toISOString()).toBe("2026-12-18T18:00:00.000Z");
  });

  it("ignores unknown keys", () => {
    expect(parseExtraction(json({ ...EMPTY, ghi_chu: "x", tasks: [{ text: "a", priority: 9 }] }))?.tasks).toEqual([{ text: "a", dueDate: null }]);
  });
});

describe("taskFingerprint", () => {
  it("is 32 hex characters and stable across runs", () => {
    const fp = taskFingerprint("g1", "task", "Gửi báo giá cho chị Hoa");
    expect(fp).toMatch(/^[0-9a-f]{32}$/);
    expect(taskFingerprint("g1", "task", "Gửi báo giá cho chị Hoa")).toBe(fp);
    // Giá trị cố định: đổi cách tính sẽ làm mọi việc đã lưu sinh bản sao, nên khoá nó lại.
    expect(fp).toBe("cf6b6b2898ad5a67ded23cb26e05d01e");
  });

  it("ignores case, extra spaces, trailing punctuation and Unicode composition", () => {
    const base = taskFingerprint("g1", "task", "Gửi báo giá cho chị Hoa");
    for (const same of ["gửi báo giá cho chị hoa", "  Gửi   báo giá\ncho chị Hoa  ", "Gửi báo giá cho chị Hoa.", "Gửi báo giá cho chị Hoa!!! …", "Gửi báo giá cho chị Hoa ;", "Gửi báo giá cho chị Hoa".normalize("NFD")]) {
      expect(taskFingerprint("g1", "task", same), same).toBe(base);
    }
  });

  it("differs by thread, kind, wording and (for events) start time", () => {
    const base = taskFingerprint("g1", "task", "Gửi báo giá");
    expect(taskFingerprint("g2", "task", "Gửi báo giá")).not.toBe(base);
    expect(taskFingerprint("g1", "task", "Gửi báo giá lô 2")).not.toBe(base);
    const at = new Date("2026-12-18T02:00:00Z");
    const event = taskFingerprint("g1", "event", "Gửi báo giá", at);
    expect(event).not.toBe(base);
    expect(taskFingerprint("g1", "event", "gửi báo giá.", new Date(at))).toBe(event);
    expect(taskFingerprint("g1", "event", "Gửi báo giá", new Date("2026-12-18T03:00:00Z"))).not.toBe(event);
    expect(() => taskFingerprint("g1", "event", "x")).toThrow(RangeError);
  });

  it("does not let field boundaries blur (g1+task… vs g1t+ask…)", () => {
    expect(taskFingerprint("g1", "task", "ab")).not.toBe(taskFingerprint("g1t", "task", "ab".slice(0)));
    expect(taskFingerprint("a", "task", "btask")).not.toBe(taskFingerprint("ab", "task", "task"));
  });

  it("normalises the text the same way the fingerprint does", () => {
    expect(normalizeForFingerprint("  Việc   MỚI ?! ")).toBe("việc mới");
  });
});

describe("isUpcoming", () => {
  const event = (start: string) => ({ title: "h", start: new Date(start), end: new Date(Date.parse(start) + 3_600_000) });
  const now = new Date("2026-12-13T00:00:00Z");
  it("keeps only events that start after now", () => {
    expect(isUpcoming(event("2026-12-13T00:00:01Z"), now)).toBe(true);
    expect(isUpcoming(event("2026-12-13T00:00:00Z"), now)).toBe(false);
    expect(isUpcoming(event("2026-12-12T23:59:59Z"), now)).toBe(false);
  });
});
