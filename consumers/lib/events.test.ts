import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeGateway } from "../testing/fakeGateway.js";
import { createEventSink, eventSummary } from "./events.js";
import { createGatewayClient, GatewayError, type EmitEventInput, type GatewayThread } from "./gateway.js";

const BASE = "http://gw.test";
const KEY = "zg_events_key";
const THREAD: GatewayThread = { id: "t1", type: "user", name: "Khách A", tags: [], member_count: null, last_message_at: null };

function setup() {
  const fake = createFakeGateway(BASE, KEY, [THREAD], []);
  const client = createGatewayClient({
    baseUrl: BASE,
    apiKey: KEY,
    fetch: (async (input: URL | RequestInfo, init?: RequestInit) => fake.handle(new URL(String(input)), init)) as typeof fetch,
  });
  return { fake, client };
}

const EVENT: EmitEventInput = {
  type: "alert.waiting",
  source: "telegram-alert",
  severity: "warn",
  title: "Khách A (chat riêng)",
  summary: "Zalo · cần anh xem ngay (09:45 – 10:00)\n• Khách A (chat riêng) · 06:50 · chờ anh trả lời hơn 3 giờ",
  thread_id: "t1",
  msg_ids: ["m1"],
  dedupe_key: "alert.waiting:t1:m1",
};

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "warn").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { logs.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe("gateway client: events", () => {
  it("emitEvent posts the body as is and returns id as a string; the same dedupe_key returns the old event", async () => {
    const { fake, client } = setup();
    const first = await client.emitEvent(EVENT);
    expect(first).toEqual({ id: "1", created_at: expect.any(String) });
    expect(fake.state.eventPosts[0]).toEqual(EVENT);
    const again = await client.emitEvent(EVENT);
    expect(again.id).toBe("1");
    expect(fake.state.events).toHaveLength(1);
  });

  it("emitEvent: 403 becomes GatewayError with status 403; the server message never shows", async () => {
    const { fake, client } = setup();
    fake.state.eventsFail = 403;
    const error = await client.emitEvent(EVENT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).status).toBe(403);
    expect((error as GatewayError).code).toBe("forbidden");
    expect((error as Error).message).not.toContain("boom");
  });

  it("emitEvent: a network error is a GatewayError without status", async () => {
    const { fake, client } = setup();
    fake.state.eventsThrow = true;
    const error = await client.emitEvent(EVENT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).status).toBeUndefined();
    expect((error as Error).message).toBe("Gateway POST /v1/events failed: network error");
  });

  it("emitEvent refuses a bad body before calling, naming only the field", async () => {
    const { fake, client } = setup();
    const bad: [Partial<EmitEventInput>, string][] = [
      [{ type: "message.created" as EmitEventInput["type"] }, "type"],
      [{ source: "Telegram Alert" }, "source"],
      [{ title: "" }, "title"],
      [{ title: "x".repeat(201) }, "title"],
      [{ summary: "x".repeat(4001) }, "summary"],
      [{ msg_ids: Array.from({ length: 51 }, (_, i) => String(i)) }, "msg_ids"],
      [{ draft_id: "12a" }, "draft_id"],
      [{ data: { blob: "x".repeat(9000) } }, "data"],
    ];
    for (const [patch, field] of bad) {
      await expect(client.emitEvent({ ...EVENT, ...patch })).rejects.toThrow(`rejected an invalid ${field}`);
    }
    expect(fake.state.eventPosts).toHaveLength(0);
  });

  it("listEvents sends after, types and limit, and reads events oldest first with next_after", async () => {
    const { fake, client } = setup();
    await client.emitEvent(EVENT);
    await client.emitEvent({ ...EVENT, type: "digest.morning", thread_id: undefined, msg_ids: undefined, dedupe_key: "digest.morning:2026-12-17" });
    await client.emitEvent({ ...EVENT, type: "reply.draft", dedupe_key: "draft:500" });
    const page = await client.listEvents("0", ["alert.waiting", "reply.draft"], 500);
    expect(fake.state.calls.at(-1)).toBe("/v1/events?after=0&types=alert.waiting%2Creply.draft&limit=200");
    expect(page.events.map((event) => [event.id, event.type])).toEqual([["1", "alert.waiting"], ["3", "reply.draft"]]);
    expect(page.next_after).toBe("3");
    expect(page.events[0]?.thread_id).toBe("t1");
    const rest = await client.listEvents("3");
    expect(rest).toEqual({ events: [], next_after: null });
    await expect(client.listEvents("abc")).rejects.toThrow(/malformed cursor/);
  });
});

describe("createEventSink", () => {
  it("adds the source, clips title and summary, and counts ok", async () => {
    const { fake, client } = setup();
    const sink = createEventSink(client, "telegram-digest");
    await sink.emit({ type: "digest.morning", severity: "info", title: `  Bản tin   sáng ${"x".repeat(300)}`, summary: "y".repeat(5000), dedupe_key: "digest.morning:2026-12-17" });
    const body = fake.state.eventPosts[0] as { source: string; title: string; summary: string };
    expect(body.source).toBe("telegram-digest");
    expect(body.title.startsWith("Bản tin sáng x")).toBe(true);
    expect(body.title.length).toBe(200);
    expect(body.summary.length).toBe(4000);
    expect(sink.counts()).toEqual({ ok: 1, fail: 0, off: 0 });
    expect(sink.summary()).toBe("event_ok=1 event_fail=0 event_off=0");
  });

  it("403: counts off, warns once, and does not call again in the same run", async () => {
    const { fake, client } = setup();
    fake.state.eventsFail = 403;
    const sink = createEventSink(client, "telegram-alert");
    await sink.emit({ ...EVENT, source: undefined } as never);
    await sink.emit({ type: "reply.draft", severity: "info", title: "Nháp", draft_id: "500", dedupe_key: "draft:500" });
    await sink.emit({ type: "alert.quote", severity: "warn", title: "Báo giá" });
    expect(sink.summary()).toBe("event_ok=0 event_fail=0 event_off=3");
    expect(fake.state.eventPosts).toHaveLength(1);
    expect(logs.filter((line) => line.includes("events off"))).toHaveLength(1);
  });

  it("network error or 5xx: counts fail, never throws, and logs no content", async () => {
    const { fake, client } = setup();
    const sink = createEventSink(client, "telegram-weekly");
    fake.state.eventsThrow = true;
    await sink.emit({ type: "digest.weekly", severity: "info", title: "Tổng kết tuần", summary: "NỘI-DUNG-RIÊNG" });
    fake.state.eventsThrow = false;
    fake.state.eventsFail = 500;
    await sink.emit({ type: "digest.weekly", severity: "info", title: "Tổng kết tuần", summary: "NỘI-DUNG-RIÊNG" });
    fake.state.eventsFail = null;
    await sink.emit({ type: "digest.weekly", severity: "info", title: "Tổng kết tuần", summary: "NỘI-DUNG-RIÊNG" });
    expect(sink.counts()).toEqual({ ok: 1, fail: 2, off: 0 });
    expect(logs.join("\n")).not.toContain("NỘI-DUNG-RIÊNG");
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("eventSummary keeps surrogate pairs whole", () => {
    const text = `${"a".repeat(3999)}😀`;
    expect(eventSummary(text)).toBe("a".repeat(3999));
  });
});
