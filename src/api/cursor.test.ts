import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, toPage } from "./cursor.js";

const digits = /^\d{1,18}$/;
const raw = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("cursor", () => {
  it("round-trips a microsecond timestamp and id as base64url", () => {
    const cursor = { ts: "2026-12-07T01:02:03.123456Z", id: "42" };
    const encoded = encodeCursor(cursor);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(encoded, digits)).toEqual(cursor);
  });

  it.each([
    "", "!!!", raw("x"), raw({ ts: 1 }), raw(["2026-12-07T00:00:00Z"]), raw(["2026-12-07T00:00:00Z", 1]),
    raw(["2026-02-30T00:00:00Z", "1"]), raw(["0000-01-01T00:00:00Z", "1"]), raw(["yesterday", "1"]),
    raw(["2026-12-07T00:00:00Z", "1; DROP TABLE messages"]),
  ])("rejects %j", (value) => {
    expect(decodeCursor(value, digits)).toBeNull();
  });

  it("sets next_cursor only when there is another page, and always keeps a resume position", () => {
    const rows = [1, 2, 3].map((id) => ({ id, cursor_ts: "2026-12-07T00:00:00.000000Z", cursor_id: String(id) }));
    const full = toPage(rows, 2);
    expect(full.data).toEqual([{ id: 1 }, { id: 2 }]);
    expect(decodeCursor(full.next_cursor ?? "", digits)?.id).toBe("2");
    const last = toPage(rows.slice(2), 2, full.next_cursor);
    expect(last.next_cursor).toBeNull();
    expect(decodeCursor(last.last_cursor ?? "", digits)?.id).toBe("3");
    expect(toPage([], 2, last.last_cursor)).toEqual({ data: [], next_cursor: null, last_cursor: last.last_cursor });
  });
});
