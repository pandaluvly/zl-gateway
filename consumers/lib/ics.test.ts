import { describe, expect, it } from "vitest";
import { buildIcs } from "./ics.js";

const event = { taskId: "20", title: "khảo sát; sân, cổng\nsau", description: "Từ Zalo: Nhóm", start: new Date("2027-01-02T08:00:00Z"), end: new Date("2027-01-02T09:00:00Z"), now: new Date("2027-01-02T03:07:30.123Z") };

describe("buildIcs", () => {
  it("writes UTC times, a fixed UID and escaped text, one property per CRLF line", () => {
    const ics = buildIcs(event);
    expect(ics).toContain("\r\nDTSTAMP:20270102T030730Z\r\nDTSTART:20270102T080000Z\r\nDTEND:20270102T090000Z\r\n");
    expect(ics).toContain("SUMMARY:khảo sát\\; sân\\, cổng sau\r\n");
    expect(ics.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    expect(/UID:(.*)/.exec(ics)?.[1]).toBe(/UID:(.*)/.exec(buildIcs({ ...event, title: "khác" }))?.[1]);
  });

  it("folds long lines at 75 bytes without breaking a character, and unfolds to the same text", () => {
    const title = "Họp với khách ở quán để chốt sơ đồ bàn ghế 🎪 ".repeat(5).trim();
    const ics = buildIcs({ ...event, title });
    for (const line of ics.split("\r\n")) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
    expect(ics.replace(/\r\n /g, "")).toContain(`SUMMARY:${title}\r\n`);
  });
});
