import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCallbackData } from "../lib/callbackData.js";
import type { GatewayMessage, GatewayThread } from "../lib/gateway.js";
import { createFakeGateway, type FakeTask } from "../testing/fakeGateway.js";
import { EnvError, main, parseEnv, runTelegramEvening, type JobDeps } from "./main.js";
import { TEST_PROFILE_ENV } from "../testing/profile.js";

const GW = "http://gw.test";
const KEY = "zg_digest_test_key";
const BOT = "123456:ABCdefGhIJKlmNoPQRsTUVwxyz-0123456789";
const CHAT = "987654321";
const OWNER = "1111";
const KUMA = "http://kuma.test:3001/api/push/pushTOKEN123?status=up&msg=OK";
const NOW = new Date("2026-12-15T14:00:30.000Z"); // 21:00 VN, T3 15/12/2026

const ENV = {
  JOBS_PROFILE: TEST_PROFILE_ENV,
  GATEWAY_URL: GW,
  DIGEST_GATEWAY_API_KEY: KEY,
  TELEGRAM_BOT_TOKEN: BOT,
  DIGEST_TELEGRAM_CHAT_ID: CHAT,
  OWNER_UID: OWNER,
  EVENING_KUMA_PUSH_URL: KUMA,
};

const thread = (id: string, name: string, type: string, last: string | null, tags = ["nang"]): GatewayThread =>
  ({ id, type, name, tags, member_count: null, last_message_at: last });
let seq = 100;
const msg = (threadId: string, ts: string, sender: string, text: string | null, over: Partial<GatewayMessage> = {}): GatewayMessage =>
  ({ msg_id: String(seq++), thread_id: threadId, sender_uid: `uid-${sender}`, sender_name: sender, ts, type: "webchat", text, recalled_at: null, ...over });
const task = (id: string, text: string, over: Partial<FakeTask> = {}): FakeTask => ({
  id, thread_id: "g1", thread_name: "Nắng Ekip Alpha", source: "zalo", kind: "task", text, due_date: null, event_start: null, event_end: null, status: "open",
  snooze_until: null, done_by: null, calendar_event_id: null, created_at: "2026-12-10T03:00:00.000Z", updated_at: "2026-12-10T03:00:00.000Z", closed_at: null, ...over,
});

type Button = { text: string; callback_data: string };
type Sent = { chat_id: string; text: string; parse_mode?: string; reply_markup?: { inline_keyboard: Button[][] } };

function world(threads: GatewayThread[], messages: GatewayMessage[], tasks: FakeTask[], options: { env?: Partial<typeof ENV>; gatewayFail?: number; tasksFail?: number; telegramStatus?: number } = {}) {
  const gateway = createFakeGateway(GW, KEY, threads, messages, 2, tasks);
  if (options.gatewayFail) gateway.state.fail = options.gatewayFail;
  if (options.tasksFail) gateway.state.tasksFail = options.tasksFail;
  const kuma: URL[] = [];
  const sent: Sent[] = [];
  const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (gateway.handles(url)) return gateway.handle(url, init);
    if (url.hostname === "api.telegram.org") {
      if (options.telegramStatus) return new Response(JSON.stringify({ ok: false, description: `Unauthorized ${BOT}` }), { status: options.telegramStatus });
      sent.push(JSON.parse(String(init?.body)) as Sent);
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }
    if (url.hostname === "kuma.test") { kuma.push(url); return new Response("{\"ok\":true}"); }
    throw new Error(`unexpected fetch ${url.hostname}`);
  }) as typeof fetch;
  return { gateway, kuma, sent, fetchMock, env: { ...ENV, ...options.env } as Record<string, string | undefined> };
}

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "warn").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { logs.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });

const deps = (w: ReturnType<typeof world>, now: Date = NOW): JobDeps => ({ env: w.env, fetch: w.fetchMock, now: () => now });
const kumaMsg = (w: ReturnType<typeof world>): string | null | undefined => w.kuma[0]?.searchParams.get("msg");

describe("parseEnv", () => {
  it("names only the invalid variables, never the values, and needs no Claude token", () => {
    try {
      parseEnv({ ...ENV, TELEGRAM_BOT_TOKEN: "not-a-token-SECRETVALUE", OWNER_UID: "abc", DIGEST_GATEWAY_API_KEY: "sk_wrong" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(EnvError);
      expect((error as EnvError).keys.sort()).toEqual(["DIGEST_GATEWAY_API_KEY", "OWNER_UID", "TELEGRAM_BOT_TOKEN"]);
      expect((error as Error).message).not.toContain("SECRETVALUE");
    }
    expect(parseEnv({ ...ENV, EVENING_KUMA_PUSH_URL: undefined }).EVENING_KUMA_PUSH_URL).toBeUndefined();
  });
});

// 3 chat riêng chờ, 1 chat chỉ xác nhận, 1 chat Minh trả lời, 1 chat quá 72 giờ, 1 group.
const THREADS = [
  thread("g1", "Nắng Ekip Alpha", "group", "2026-12-15T05:00:00Z"),
  thread("u-mon", "Khách Thứ Hai", "user", "2026-12-14T07:05:00Z"),
  thread("u-today", "Khách Hôm Nay", "user", "2026-12-15T11:40:00Z", ["bep-dm"]),
  thread("u-ack", "Khách Chỉ Ok", "user", "2026-12-15T09:00:00Z"),
  thread("u-owner", "Khách Đã Trả Lời", "user", "2026-12-15T09:30:00Z"),
  thread("u-old", "Khách Cũ", "user", "2026-12-12T14:00:29Z"),
  thread("u-both", "Khách Hai Nhãn", "user", "2026-12-15T12:00:00Z", ["nang", "bep-dm"]),
];
const MESSAGES: GatewayMessage[] = [
  msg("u-mon", "2026-12-14T07:05:00Z", "Khách Thứ Hai", "BÍ-MẬT-NỘI-DUNG anh ơi"),
  msg("u-today", "2026-12-15T11:40:00Z", "Khách Hôm Nay", "báo giá giúp em"),
  msg("u-ack", "2026-12-15T08:00:00Z", "Khách Chỉ Ok", "em gửi file"),
  msg("u-ack", "2026-12-15T09:00:00Z", "Khách Chỉ Ok", "Dạ vâng"),
  msg("u-owner", "2026-12-15T09:00:00Z", "Khách Đã Trả Lời", "chào anh"),
  msg("u-owner", "2026-12-15T09:30:00Z", "Minh", "anh nhận rồi", { sender_uid: OWNER }),
  msg("u-old", "2026-12-12T14:00:29Z", "Khách Cũ", "quá lâu rồi"),
  msg("u-both", "2026-12-15T12:00:00Z", "Khách Hai Nhãn", null, { type: "chat.voice" }),
  msg("g1", "2026-12-15T05:00:00Z", "Chị Hoa", "tin group không tính"),
];
const TASKS = [
  task("10", "Gửi hợp đồng cho khách", { due_date: "2026-12-15" }),
  task("11", "Chốt lịch khảo sát", { due_date: "2026-12-13", thread_id: null, thread_name: null, source: "manual" }),
  task("12", "Nhắc lại sau", { status: "snoozed", snooze_until: "2026-12-15" }),
  task("13", "Việc chưa có hạn"),
  task("14", "Việc hạn mai", { due_date: "2026-12-16" }),
  task("15", "Việc đã xong", { due_date: "2026-12-15", status: "done" }),
  task("16", "Hẹn không phải việc", { due_date: "2026-12-15", kind: "event" }),
];

describe("telegram-evening job", () => {
  it("sends one message with the three sections, Xong/Mai buttons per task, and pushes Kuma up", async () => {
    const w = world(THREADS, MESSAGES, TASKS);
    const result = await runTelegramEvening(deps(w));
    expect(result).toEqual({ ok: true, tasksToday: 2, tasksOverdue: 1, noDue: 1, waiting: 3, parts: 1 });
    expect(w.sent).toHaveLength(1);
    const body = w.sent[0]!;
    expect(body.chat_id).toBe(CHAT);
    expect(body).not.toHaveProperty("parse_mode");
    expect(body.text).toBe([
      "Chốt ngày T3, 15/12/2026",
      "== Việc hạn hôm nay chưa xong ==",
      "1. Gửi hợp đồng cho khách · Nắng Ekip Alpha",
      "2. Nhắc lại sau · Nắng Ekip Alpha",
      "== Việc quá hạn ==",
      "3. Chốt lịch khảo sát · Anh tự thêm · hạn 13/12",
      "== Chat riêng chờ anh trả lời ==",
      "- Khách Thứ Hai · từ T2 14:05",
      "- Khách Hôm Nay · từ 18:40",
      "- Khách Hai Nhãn · từ 19:00",
      "Còn 1 việc chưa có hạn, xem ở bản tin sáng.",
    ].join("\n"));
    // Nút đúng id, đánh số theo dòng.
    const keyboard = body.reply_markup?.inline_keyboard ?? [];
    expect(keyboard.map((row) => row.map((b) => b.text))).toEqual([["Xong 1", "Mai 1"], ["Xong 2", "Mai 2"], ["Xong 3", "Mai 3"]]);
    expect(keyboard.map((row) => row.map((b) => parseCallbackData(b.callback_data)))).toEqual([
      [{ scope: "t", id: "10", action: "done" }, { scope: "t", id: "10", action: "snooze" }],
      [{ scope: "t", id: "12", action: "done" }, { scope: "t", id: "12", action: "snooze" }],
      [{ scope: "t", id: "11", action: "done" }, { scope: "t", id: "11", action: "snooze" }],
    ]);
    // Không nội dung tin Zalo.
    for (const secret of ["BÍ-MẬT-NỘI-DUNG", "báo giá giúp em", "quá lâu rồi", "Khách Chỉ Ok", "Khách Đã Trả Lời", "Khách Cũ", "Việc hạn mai", "Việc đã xong"]) expect(body.text).not.toContain(secret);
    expect(w.kuma).toHaveLength(1);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("up");
    expect(kumaMsg(w)).toBe("tasks_today=2 tasks_overdue=1 no_due=1 waiting=3 parts=1 event_ok=1 event_fail=0 event_off=0");
    expect(w.kuma[0]?.pathname).toBe("/api/push/pushTOKEN123");
  });

  it("reads open and snoozed tasks of kind task and every private thread (no tag filter), never writes", async () => {
    const w = world(THREADS, MESSAGES, TASKS);
    await runTelegramEvening(deps(w));
    const calls = w.gateway.state.calls;
    expect(calls.some((c) => c.startsWith("/v1/tasks") && c.includes("status=open") && c.includes("kind=task"))).toBe(true);
    expect(calls.some((c) => c.startsWith("/v1/tasks") && c.includes("status=snoozed") && c.includes("kind=task"))).toBe(true);
    const threadLists = calls.filter((c) => c.startsWith("/v1/threads?"));
    expect(threadLists.length).toBeGreaterThan(0);
    for (const c of threadLists) {
      expect(c).toContain("type=user");
      expect(c).not.toContain("tag=");
    }
    // Không đọc tin group, không đọc chat im quá 72 giờ.
    expect(calls.some((c) => c.startsWith("/v1/threads/g1/") || c.startsWith("/v1/threads/u-old/"))).toBe(false);
    expect(w.gateway.state.postBatches).toEqual([]);
    expect(w.gateway.state.patches).toEqual([]);
  });

  it("counts a chat tagged with both labels once", async () => {
    const w = world([THREADS[6]!], [MESSAGES[7]!], []);
    expect(await runTelegramEvening(deps(w))).toMatchObject({ waiting: 1, parts: 1 });
    expect(w.sent[0]?.text).toBe("Chốt ngày T3, 15/12/2026\n== Chat riêng chờ anh trả lời ==\n- Khách Hai Nhãn · từ 19:00");
    expect(w.sent[0]).not.toHaveProperty("reply_markup");
  });

  it("filters out acknowledgements, chats the owner answered, and chats older than 72 hours", async () => {
    const w = world(THREADS.filter((t) => ["u-ack", "u-owner", "u-old"].includes(t.id)), MESSAGES, []);
    const result = await runTelegramEvening(deps(w));
    expect(result).toMatchObject({ ok: true, waiting: 0, parts: 0 });
  });

  it("sends nothing and still pushes Kuma up when all three sections are empty (even with tasks without a due date)", async () => {
    const w = world(THREADS.filter((t) => t.type === "group"), MESSAGES, [task("13", "Việc chưa có hạn"), task("14", "Hạn mai", { due_date: "2026-12-16" })]);
    const result = await runTelegramEvening(deps(w));
    expect(result).toEqual({ ok: true, tasksToday: 0, tasksOverdue: 0, noDue: 1, waiting: 0, parts: 0 });
    expect(w.sent).toEqual([]);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("up");
    expect(kumaMsg(w)).toBe("tasks_today=0 tasks_overdue=0 no_due=1 waiting=0 parts=0 event_ok=0 event_fail=0 event_off=0");
  });

  it("splits a long evening into several messages, each with the buttons of the tasks it carries", async () => {
    const long = "x".repeat(250);
    const tasks = Array.from({ length: 40 }, (_, i) => task(String(200 + i), `${long} ${i}`, { due_date: i < 20 ? "2026-12-15" : "2026-12-14" }));
    const w = world([THREADS[0]!], [], tasks);
    const result = await runTelegramEvening(deps(w));
    expect(result).toMatchObject({ tasksToday: 20, tasksOverdue: 20 });
    expect(w.sent.length).toBeGreaterThan(1);
    expect(result.parts).toBe(w.sent.length);
    const numbers: number[] = [];
    for (const part of w.sent) {
      expect(part.text.length).toBeLessThanOrEqual(3900);
      const inText = [...part.text.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
      const inButtons = (part.reply_markup?.inline_keyboard ?? []).map((row) => Number(/^Xong (\d+)$/.exec(row[0]!.text)?.[1]));
      expect(inButtons).toEqual(inText);
      numbers.push(...inText);
    }
    expect(numbers).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(kumaMsg(w)).toBe(`tasks_today=20 tasks_overdue=20 no_due=0 waiting=0 parts=${w.sent.length} event_ok=1 event_fail=0 event_off=0`);
  });

  it("caps at 20 tasks per section with an overflow line", async () => {
    const tasks = Array.from({ length: 22 }, (_, i) => task(String(300 + i), `việc ${i}`, { due_date: "2026-12-10" }));
    const w = world([THREADS[0]!], [], tasks);
    const result = await runTelegramEvening(deps(w));
    expect(result).toMatchObject({ tasksOverdue: 22 });
    const text = w.sent.map((p) => p.text).join("\n");
    expect(text.match(/^\d+\. /gm)).toHaveLength(20);
    expect(text).toContain("… và 2 mục nữa");
    expect(text).toContain("hạn 10/12");
  });

  it("fails at the gateway stage on HTTP 500: exit 1, Kuma down, nothing sent", async () => {
    const w = world(THREADS, MESSAGES, TASKS, { gatewayFail: 500 });
    expect(await main(deps(w))).toBe(1);
    expect(w.sent).toEqual([]);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("down");
    expect(kumaMsg(w)).toBe("failed at gateway: GatewayError");
  });

  it("fails at the gateway stage when the key lacks the tasks permission (403)", async () => {
    const w = world(THREADS, MESSAGES, TASKS, { tasksFail: 403 });
    expect(await runTelegramEvening(deps(w))).toMatchObject({ ok: false, stage: "gateway" });
    expect(w.sent).toEqual([]);
  });

  it("fails at the telegram stage without leaking the token, Kuma down, exit 1", async () => {
    const w = world(THREADS, MESSAGES, TASKS, { telegramStatus: 401 });
    const result = await runTelegramEvening(deps(w));
    expect(result).toMatchObject({ ok: false, stage: "telegram", parts: 0 });
    expect(kumaMsg(w)).toBe("failed at telegram: TelegramError");
    expect(logs.join("\n")).toContain("HTTP 401");
    expect(logs.join("\n")).not.toContain(BOT);
    expect(await main(deps(world(THREADS, MESSAGES, TASKS, { telegramStatus: 401 })))).toBe(1);
  });

  it("fails at the env stage naming only the variables, and still reports down to Kuma", async () => {
    const w = world(THREADS, MESSAGES, TASKS, { env: { OWNER_UID: "someone-SECRETVALUE", DIGEST_GATEWAY_API_KEY: "" } });
    expect(await main(deps(w))).toBe(1);
    expect(w.gateway.state.calls).toEqual([]);
    expect(kumaMsg(w)).toBe("failed at env: EnvError");
    const out = logs.join("\n");
    expect(out).toContain("OWNER_UID");
    expect(out).not.toContain("SECRETVALUE");
  });

  it("works without a Kuma URL", async () => {
    const w = world(THREADS, MESSAGES, TASKS, { env: { EVENING_KUMA_PUSH_URL: undefined } });
    expect(await main(deps(w))).toBe(0);
    expect(w.kuma).toEqual([]);
    expect(w.sent).toHaveLength(1);
  });

  it("returns exit code 0 on success", async () => {
    expect(await main(deps(world(THREADS, MESSAGES, TASKS)))).toBe(0);
  });

  it("never logs task text, chat names, message content or secrets", async () => {
    const w = world(THREADS, MESSAGES, TASKS);
    await runTelegramEvening(deps(w));
    const out = logs.join("\n");
    expect(out).not.toBe("");
    const secretish = [
      "BÍ-MẬT-NỘI-DUNG", "báo giá giúp em", "Gửi hợp đồng", "Chốt lịch", "Khách Thứ Hai", "Khách Hôm Nay", "Nắng Ekip Alpha", KEY, BOT, "ABCdefGhIJKlmNoPQRsTUVwxyz", CHAT, OWNER, "pushTOKEN123",
    ];
    for (const value of secretish) expect(out).not.toContain(value);
    expect(out).toContain("\"tasksToday\":2");
  });
});

describe("mọi chat riêng (spec 2026-12-17 §1)", () => {
  it("chat riêng không nhãn cũng vào mục chờ, không ghi nhãn; group không nhãn không bao giờ được đọc", async () => {
    const threads = [
      thread("u-free", "Khách Không Nhãn", "user", "2026-12-15T10:00:00Z", []),
      thread("g-free", "Group Không Nhãn", "group", "2026-12-15T10:30:00Z", []),
    ];
    const messages = [
      msg("u-free", "2026-12-15T10:00:00Z", "Khách Không Nhãn", "anh ơi chốt giúp em"),
      msg("g-free", "2026-12-15T10:30:00Z", "Người Lạ", "GROUP-KHONG-NHAN"),
    ];
    const w = world(threads, messages, []);
    expect(await runTelegramEvening(deps(w))).toMatchObject({ ok: true, waiting: 1 });
    expect(w.sent[0]?.text).toContain("- Khách Không Nhãn · từ 17:00");
    expect(w.sent.map((s) => s.text).join("\n")).not.toContain("Group Không Nhãn");
    expect(w.gateway.state.calls.some((c) => c.startsWith("/v1/threads/g-free/"))).toBe(false);
  });
});

describe("sự kiện và profile (spec 2026-12-17 §3, §4)", () => {
  it("sent ⇒ one digest.evening event with the text as summary; nothing sent ⇒ no event", async () => {
    const w = world(THREADS, MESSAGES, TASKS);
    await runTelegramEvening(deps(w));
    expect(w.gateway.state.events).toHaveLength(1);
    expect(w.gateway.state.events[0]).toMatchObject({
      type: "digest.evening", source: "telegram-evening", severity: "info", thread_id: null, title: "Chốt ngày · T3, 15/12/2026",
      summary: w.sent[0]!.text, dedupe_key: "digest.evening:2026-12-15", data: { tasks_today: 2, tasks_overdue: 1, no_due: 1, waiting: 3 },
    });
    const empty = world([], [], []);
    await runTelegramEvening(deps(empty));
    expect(empty.gateway.state.eventPosts).toHaveLength(0);
  });

  it("403 ⇒ event_off, network error ⇒ event_fail, job up either way", async () => {
    const off = world(THREADS, MESSAGES, TASKS);
    off.gateway.state.eventsFail = 403;
    expect((await runTelegramEvening(deps(off))).ok).toBe(true);
    expect(kumaMsg(off)).toContain("parts=1 event_ok=0 event_fail=0 event_off=1");
    const down = world(THREADS, MESSAGES, TASKS);
    down.gateway.state.eventsThrow = true;
    expect((await runTelegramEvening(deps(down))).ok).toBe(true);
    expect(kumaMsg(down)).toContain("parts=1 event_ok=0 event_fail=1 event_off=0");
  });

  it("another profile: the waiting title uses its call; a broken profile stops at stage profile", async () => {
    const hoa = { owner: { name: "Hoa", call: "chị", self: "em", alias: null }, scope_tags: [], digest_sections: [], weekly_sections: [], quote: null, reply_style: null };
    const w = world(THREADS, MESSAGES, TASKS, { env: { JOBS_PROFILE: JSON.stringify(hoa) } as Partial<typeof ENV> });
    await runTelegramEvening(deps(w));
    expect(w.sent[0]?.text).toContain("== Chat riêng chờ chị trả lời ==");
    expect(w.sent[0]?.text).not.toContain("chờ anh");
    const bad = world(THREADS, MESSAGES, TASKS, { env: { JOBS_PROFILE: "{" } as Partial<typeof ENV> });
    expect(await runTelegramEvening(deps(bad))).toMatchObject({ ok: false, stage: "profile" });
    expect(kumaMsg(bad)).toBe("failed at profile: ProfileError");
  });
});
