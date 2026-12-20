import { describe, expect, it } from "vitest";
import { buildCallbackData, buildPickData, isTaskId, isThreadPickId, parseCallbackData } from "./callbackData.js";

describe("parseCallbackData", () => {
  it("accepts the four valid pairs", () => {
    expect(parseCallbackData("t:12:done")).toEqual({ scope: "t", id: "12", action: "done" });
    expect(parseCallbackData("t:12:snooze")).toEqual({ scope: "t", id: "12", action: "snooze" });
    expect(parseCallbackData("e:7:create")).toEqual({ scope: "e", id: "7", action: "create" });
    expect(parseCallbackData("e:7:dismiss")).toEqual({ scope: "e", id: "7", action: "dismiss" });
  });

  it("rejects wrong pairs, bad ids, extra text and non-strings", () => {
    for (const bad of [
      "t:12:create", "t:12:dismiss", "e:12:done", "e:12:snooze", "x:12:done", "t::done", "t:abc:done", "t:-1:done",
      "t:1234567890123456789:done", "t:12:done ", " t:12:done", "t:12:done\n", "t:12:DONE", "t:12", "t:12:done:x", "", "t:1 2:done",
    ]) expect(parseCallbackData(bad), bad).toBeNull();
    expect(parseCallbackData(null)).toBeNull();
    expect(parseCallbackData(undefined)).toBeNull();
    expect(parseCallbackData(42 as unknown as string)).toBeNull();
  });
});

describe("buildCallbackData", () => {
  it("round-trips and stays within Telegram's 64 bytes even for the longest id", () => {
    const id = "9".repeat(18);
    for (const [scope, action] of [["t", "done"], ["t", "snooze"], ["e", "create"], ["e", "dismiss"]] as const) {
      const data = buildCallbackData(scope as never, id, action as never);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(parseCallbackData(data)).toEqual({ scope, id, action });
    }
  });
  it("refuses an id that is not a plain number", () => {
    expect(() => buildCallbackData("t", "12:done", "done")).toThrow(RangeError);
    expect(() => buildCallbackData("t", "1".repeat(19), "done")).toThrow(RangeError);
    expect(isTaskId("1000")).toBe(true);
    expect(isTaskId("")).toBe(false);
  });
});

describe("draft buttons (o:) and thread pick (r:)", () => {
  it("parses and builds o:<id>:send|ok|no|drop", () => {
    for (const action of ["send", "ok", "no", "drop"] as const) {
      const data = buildCallbackData("o", "9".repeat(18), action);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(parseCallbackData(data)).toEqual({ scope: "o", id: "9".repeat(18), action });
    }
    for (const bad of ["o:12:done", "o:12:create", "t:12:send", "e:12:ok", "o:abc:send", "o:12:SEND", "o:12:send "]) expect(parseCallbackData(bad), bad).toBeNull();
    expect(() => buildCallbackData("o", "12:x", "send")).toThrow(RangeError);
  });

  it("parses and builds r:<thread_id> for numeric ids up to 40 digits only", () => {
    const id = "1".repeat(40);
    expect(buildPickData(id)).toBe(`r:${id}`);
    expect(Buffer.byteLength(buildPickData(id))).toBeLessThanOrEqual(64);
    expect(parseCallbackData(`r:${id}`)).toEqual({ scope: "r", id, action: "pick" });
    expect(parseCallbackData("r:123")).toEqual({ scope: "r", id: "123", action: "pick" });
    for (const bad of [`r:${"1".repeat(41)}`, "r:", "r:12a", "r:-1", "r:12:send", "r:g-1", `r:${"1".repeat(70)}`]) expect(parseCallbackData(bad), bad).toBeNull();
    expect(() => buildPickData("g-nang")).toThrow(RangeError);
    expect(() => buildPickData("1".repeat(41))).toThrow(RangeError);
    expect(isThreadPickId("5100000042")).toBe(true);
    expect(isThreadPickId("abc")).toBe(false);
  });
});
