import { describe, expect, it } from "vitest";
import { CalendarError, calendarEventId, createCalendarEvent } from "./calendar.js";

const TOKEN = "ya29.SECRET-calendar-token";
const input = {
  accessToken: TOKEN,
  calendarId: "chu@example.com",
  taskId: "42",
  summary: "Khảo sát mặt bằng",
  description: "Từ Zalo: Khách Gamma",
  start: new Date("2026-12-18T02:00:00Z"), // 09:00 VN
  end: new Date("2026-12-18T03:00:00Z"),
};

const recorder = (respond: () => Response | Promise<Response>) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchMock = (async (url: URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as typeof fetch;
  return { calls, fetchMock };
};

describe("calendarEventId", () => {
  it("is a stable base32hex id (5–1024 chars of [a-v0-9]) that differs per task", () => {
    const a = calendarEventId("42");
    expect(a).toBe(calendarEventId("42"));
    expect(a).toMatch(/^[a-v0-9]{5,1024}$/);
    expect(a.startsWith("gt")).toBe(true);
    expect(calendarEventId("43")).not.toBe(a);
    expect(calendarEventId("7")).toMatch(/^[a-v0-9]{5,1024}$/);
    // 18 chữ số: dài nhất vẫn trong giới hạn.
    expect(calendarEventId("9".repeat(18)).length).toBeLessThan(1024);
  });
});

describe("createCalendarEvent", () => {
  it("POSTs the event with VN time zone, default reminders and the fixed id; returns the id", async () => {
    const { calls, fetchMock } = recorder(() => new Response(JSON.stringify({ id: "x" }), { status: 200 }));
    const id = await createCalendarEvent({ ...input, fetch: fetchMock });
    expect(id).toBe(calendarEventId("42"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://www.googleapis.com/calendar/v3/calendars/chu%40example.com/events");
    expect(calls[0]?.init.method).toBe("POST");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      id: calendarEventId("42"),
      summary: "Khảo sát mặt bằng",
      description: "Từ Zalo: Khách Gamma",
      start: { dateTime: "2026-12-18T09:00:00+07:00", timeZone: "Asia/Ho_Chi_Minh" },
      end: { dateTime: "2026-12-18T10:00:00+07:00", timeZone: "Asia/Ho_Chi_Minh" },
      reminders: { useDefault: true },
    });
  });

  it("treats 409 (an event with this id already exists) as done, with the same id", async () => {
    const { fetchMock } = recorder(() => new Response(JSON.stringify({ error: { status: "ALREADY_EXISTS" } }), { status: 409 }));
    expect(await createCalendarEvent({ ...input, fetch: fetchMock })).toBe(calendarEventId("42"));
  });

  it("fails with only the HTTP status, never the token, the body or the event text", async () => {
    const { fetchMock } = recorder(() => new Response(JSON.stringify({ error: { message: `bad ${TOKEN} Khảo sát mặt bằng` } }), { status: 403 }));
    const error = await createCalendarEvent({ ...input, fetch: fetchMock }).catch((e: unknown) => e as CalendarError);
    expect(error).toBeInstanceOf(CalendarError);
    expect((error as CalendarError).message).toBe("Calendar events.insert failed: HTTP 403");
    expect((error as CalendarError).status).toBe(403);
  });

  it("reports network errors and timeouts without echoing the cause", async () => {
    const boom = (async () => { throw new TypeError(`fetch failed ${TOKEN}`); }) as typeof fetch;
    const network = await createCalendarEvent({ ...input, fetch: boom }).then(() => new Error("expected a rejection"), (e: unknown) => e as Error);
    expect(network.message).toBe("Calendar events.insert failed: network");
    expect(network.message).not.toContain(TOKEN);
    const slow = (async (_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    })) as typeof fetch;
    const timeout = await createCalendarEvent({ ...input, fetch: slow, timeoutMs: 5 }).then(() => new Error("expected a rejection"), (e: unknown) => e as Error);
    expect(timeout.message).toBe("Calendar events.insert failed: timeout");
  });
});
