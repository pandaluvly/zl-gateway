import { describe, expect, it } from "vitest";
import { addDaysIso, dayDiff, isoDayVN, isValidIsoDay, parseVnLocal, toVnIso } from "./vnTime.js";

describe("isoDayVN", () => {
  it("uses the Vietnamese calendar day", () => {
    expect(isoDayVN(new Date("2026-12-13T00:00:00Z"))).toBe("2026-12-13");
    // 17:00 UTC = 00:00 VN ngày hôm sau
    expect(isoDayVN(new Date("2026-12-12T16:59:59Z"))).toBe("2026-12-12");
    expect(isoDayVN(new Date("2026-12-12T17:00:00Z"))).toBe("2026-12-13");
    expect(isoDayVN(new Date("2026-12-31T20:00:00Z"))).toBe("2027-01-01");
  });
});

describe("toVnIso / parseVnLocal", () => {
  it("round-trips a local time with the +07:00 offset", () => {
    const at = parseVnLocal("2026-12-18T09:00");
    expect(at?.toISOString()).toBe("2026-12-18T02:00:00.000Z");
    expect(toVnIso(at!)).toBe("2026-12-18T09:00:00+07:00");
  });

  it("accepts seconds or a space, and rejects zones, bad calendar dates and bad clocks", () => {
    expect(parseVnLocal("2026-12-18 09:00:00")?.toISOString()).toBe("2026-12-18T02:00:00.000Z");
    expect(parseVnLocal("2026-12-18T09:00Z")).toBeNull();
    expect(parseVnLocal("2026-12-18T09:00+07:00")).toBeNull();
    expect(parseVnLocal("2026-02-30T09:00")).toBeNull();
    expect(parseVnLocal("2026-12-18T24:00")).toBeNull();
    expect(parseVnLocal("2026-12-18T09:60")).toBeNull();
    expect(parseVnLocal("18/12/2026 09:00")).toBeNull();
    expect(parseVnLocal("")).toBeNull();
  });
});

describe("day arithmetic", () => {
  it("validates calendar days", () => {
    expect(isValidIsoDay("2026-12-13")).toBe(true);
    expect(isValidIsoDay("2028-02-29")).toBe(true);
    expect(isValidIsoDay("2026-02-29")).toBe(false);
    expect(isValidIsoDay("2026-13-01")).toBe(false);
    expect(isValidIsoDay("2026-1-1")).toBe(false);
  });
  it("adds days across month and year ends", () => {
    expect(addDaysIso("2026-12-13", 1)).toBe("2026-12-14");
    expect(addDaysIso("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDaysIso("2026-03-01", -1)).toBe("2026-02-28");
    expect(() => addDaysIso("nope", 1)).toThrow();
  });
  it("counts calendar days between two days", () => {
    expect(dayDiff("2026-12-10", "2026-12-13")).toBe(3);
    expect(dayDiff("2026-12-13", "2026-12-13")).toBe(0);
    expect(dayDiff("2026-12-31", "2027-01-02")).toBe(2);
    expect(dayDiff("2026-12-13", "2026-12-10")).toBe(-3);
  });
});
