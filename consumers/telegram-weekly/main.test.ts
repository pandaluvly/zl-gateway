import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayMessage, GatewayThread } from "../lib/gateway.js";
import { createFakeGateway, type FakeTask } from "../testing/fakeGateway.js";
import { EnvError, main, parseEnv, runTelegramWeekly, type JobDeps } from "./main.js";
import { TEST_PROFILE_ENV } from "../testing/profile.js";

const GW = "http://gw.test";
const KEY = "zg_weekly_test_key";
const BOT = "123456:ABCdefGhIJKlmNoPQRsTUVwxyz-0123456789";
const CHAT = "987654321";
const OWNER = "1111";
const KUMA = "http://kuma.test:3001/api/push/weeklyTOKEN123?status=up&msg=OK";
const NOW = new Date("2026-12-14T00:15:00.000Z"); // T2 07:15 VN
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();

const ENV = {
  JOBS_PROFILE: TEST_PROFILE_ENV,
  GATEWAY_URL: GW,
  WEEKLY_GATEWAY_API_KEY: KEY,
  TELEGRAM_BOT_TOKEN: BOT,
  DIGEST_TELEGRAM_CHAT_ID: CHAT,
  OWNER_UID: OWNER,
  WEEKLY_KUMA_PUSH_URL: KUMA,
};

const thread = (id: string, name: string, tags: string[], type: "group" | "user", last: string | null): GatewayThread =>
  ({ id, type, name, tags, member_count: 4, last_message_at: last });
let seq = 1;
const msg = (threadId: string, ts: string, uid: string, text = "BÍ-MẬT-NỘI-DUNG tin Zalo"): GatewayMessage =>
  ({ msg_id: String(seq++), thread_id: threadId, sender_uid: uid, sender_name: "Ai đó", ts, type: "webchat", text, recalled_at: null });
const task = (id: string, threadId: string, text: string, over: Partial<FakeTask> = {}): FakeTask => ({
  id, thread_id: threadId, thread_name: null, source: "zalo", kind: "task", text, due_date: null, event_start: null, event_end: null, status: "open",
  snooze_until: null, done_by: null, calendar_event_id: null, created_at: "2026-12-10T03:00:00.000Z", updated_at: "2026-12-10T03:00:00.000Z", closed_at: null, ...over,
});

type Sent = { chat_id: string; text: string };

function weeklyWorld(options: { threads?: GatewayThread[]; messages?: GatewayMessage[]; tasks?: FakeTask[]; env?: Partial<typeof ENV>; tasksFail?: number; telegramStatus?: number } = {}) {
  const threads = options.threads ?? [];
  const named = (options.tasks ?? []).map((t) => ({ ...t, thread_name: threads.find((x) => x.id === t.thread_id)?.name ?? null }));
  const gateway = createFakeGateway(GW, KEY, threads, options.messages ?? [], 3, named);
  if (options.tasksFail) gateway.state.tasksFail = options.tasksFail;
  const sent: Sent[] = [];
  const kuma: URL[] = [];
  const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (gateway.handles(url)) return gateway.handle(url, init);
    if (url.hostname === "kuma.test") { kuma.push(url); return new Response("{\"ok\":true}"); }
    if (url.hostname === "api.telegram.org") {
      if (options.telegramStatus) return new Response(JSON.stringify({ ok: false, description: `boom ${BOT}` }), { status: options.telegramStatus });
      sent.push(JSON.parse(String(init?.body)) as Sent);
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }
    throw new Error(`unexpected fetch ${url.hostname}`);
  }) as typeof fetch;
  const deps: JobDeps = { env: { ...ENV, ...options.env } as Record<string, string | undefined>, fetch: fetchMock, now: () => NOW };
  return { gateway, sent, kuma, deps };
}

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "warn").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { logs.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });

const lines = (text: string) => text.split("\n");

describe("parseEnv", () => {
  it("names only the invalid variables, never the values; Kuma is optional; reads its own key name", () => {
    try {
      parseEnv({ ...ENV, TELEGRAM_BOT_TOKEN: "nope-SECRETVALUE", WEEKLY_GATEWAY_API_KEY: "sk_wrong", OWNER_UID: "abc" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(EnvError);
      expect((error as EnvError).keys.sort()).toEqual(["OWNER_UID", "TELEGRAM_BOT_TOKEN", "WEEKLY_GATEWAY_API_KEY"]);
      expect((error as Error).message).not.toContain("SECRETVALUE");
    }
    expect(parseEnv({ ...ENV, WEEKLY_KUMA_PUSH_URL: undefined }).WEEKLY_KUMA_PUSH_URL).toBeUndefined();
    expect(() => parseEnv({ ...ENV, WEEKLY_GATEWAY_API_KEY: undefined, DIGEST_GATEWAY_API_KEY: KEY })).toThrow(/WEEKLY_GATEWAY_API_KEY/);
  });
});

describe("telegram-weekly: the report", () => {
  const THREADS = [
    // Nắng
    thread("s-wait48", "Khách đúng 48 giờ", ["nang"], "user", ago(48 * HOUR)),
    thread("s-wait47", "Khách 47 giờ", ["nang"], "user", ago(47 * HOUR)),
    thread("s-wait30d", "Khách đúng 30 ngày", ["nang"], "user", ago(30 * DAY)),
    thread("s-wait31d", "Khách quá 30 ngày", ["nang"], "user", ago(31 * DAY)),
    thread("s-mine", "Khách Minh nhắn cuối", ["nang"], "user", ago(6 * DAY)),
    thread("s-quiet5", "Nhóm im đúng 5 ngày", ["nang"], "group", ago(5 * DAY)),
    thread("s-quiet4", "Nhóm im 4 ngày", ["nang"], "group", ago(4 * DAY)),
    thread("s-quiet60", "Nhóm im đúng 60 ngày", ["nang"], "group", ago(60 * DAY)),
    thread("s-dead", "Nhóm chết hẳn", ["nang"], "group", ago(61 * DAY)),
    thread("s-never", "Nhóm chưa có tin", ["nang"], "group", null),
    thread("s-both", "Thread cả hai nhãn", ["nang", "bep"], "user", ago(3 * DAY)),
    // Bếp: ba nhãn, một thread mang hai nhãn chỉ hiện một lần
    thread("o-dm", "Chị Bếp nhắn", ["bep-dm"], "user", ago(4 * DAY)),
    thread("o-two", "Nhóm Bếp hai nhãn", ["bep", "bep-noibo"], "group", ago(8 * DAY)),
    thread("o-noibo", "Nội bộ Bếp", ["bep-noibo"], "group", ago(10 * DAY)),
    thread("o-user", "Anh Bếp user", ["bep"], "user", ago(2 * DAY)),
    thread("x-other", "Ngoài mảng", ["khac"], "group", ago(9 * DAY)),
  ];
  const MESSAGES = [
    msg("s-wait48", ago(48 * HOUR), "999"),
    msg("s-wait47", ago(47 * HOUR), "999"),
    msg("s-wait30d", ago(30 * DAY), "999"),
    msg("s-wait31d", ago(31 * DAY), "999"),
    msg("s-mine", ago(6 * DAY + HOUR), "999"),
    msg("s-mine", ago(6 * DAY), OWNER),
    msg("s-both", ago(3 * DAY), "999"),
    msg("o-dm", ago(5 * DAY), OWNER),
    msg("o-dm", ago(4 * DAY), "888"),
    msg("o-user", ago(2 * DAY), "777"),
  ];
  const TASKS = [
    task("1", "s-both", "gửi báo giá", { created_at: "2026-12-01T03:00:00.000Z" }),
    task("2", "o-dm", "trả lời hợp đồng", { created_at: "2026-12-12T03:00:00.000Z" }),
    task("3", "o-two", "chốt lịch", { created_at: "2026-12-10T03:00:00.000Z", status: "snoozed", snooze_until: "2026-12-20" }),
    task("4", "o-dm", "đã làm rồi", { status: "done" }),
    task("5", "x-other", "việc ngoài mảng"),
    // Hẹn: một đã tạo lịch, một chưa, một đã qua, một xa quá 7 ngày
    task("6", "s-both", "khảo sát mặt bằng", { kind: "event", status: "done", done_by: "panda", calendar_event_id: "gtabc", event_start: "2026-12-17T02:00:00.000Z", event_end: "2026-12-17T03:00:00.000Z" }),
    task("7", "o-dm", "họp triển khai", { kind: "event", event_start: "2026-12-16T08:30:00.000Z", event_end: "2026-12-16T09:30:00.000Z" }),
    task("8", "s-both", "hẹn đã qua", { kind: "event", event_start: "2026-12-13T02:00:00.000Z", event_end: "2026-12-13T03:00:00.000Z" }),
    task("9", "s-both", "hẹn quá xa", { kind: "event", event_start: "2026-12-22T02:00:00.000Z", event_end: "2026-12-22T03:00:00.000Z" }),
  ];

  const run = async () => {
    const w = weeklyWorld({ threads: THREADS, messages: MESSAGES, tasks: TASKS });
    const result = await runTelegramWeekly(w.deps);
    return { w, result, text: w.sent.map((s) => s.text).join("\n") };
  };

  it("sends one plain-text message to Minh's chat with the title and both sections", async () => {
    const { w, result, text } = await run();
    expect(result.ok).toBe(true);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]?.chat_id).toBe(CHAT);
    expect(w.sent[0]).not.toHaveProperty("parse_mode");
    expect(lines(text)[0]).toBe("Zalo · tổng kết tuần · T2, 14/12/2026");
    expect(text).toContain("== Nắng ==");
    expect(text).toContain("== Bếp ==");
    const [nang, bep] = text.split("== Bếp ==") as [string, string];

    // (1) Việc còn tồn: cũ nhất trước, snoozed có mặt, việc đã xong và việc ngoài mảng không có.
    expect(nang).toContain("• gửi báo giá · Thread cả hai nhãn · tồn 13 ngày");
    expect(bep).toContain("• chốt lịch · Nhóm Bếp hai nhãn · tồn 4 ngày");
    expect(bep).toContain("• trả lời hợp đồng · Chị Bếp nhắn · tồn 2 ngày");
    expect(lines(bep).indexOf("• chốt lịch · Nhóm Bếp hai nhãn · tồn 4 ngày")).toBeLessThan(lines(bep).indexOf("• trả lời hợp đồng · Chị Bếp nhắn · tồn 2 ngày"));
    expect(text).not.toContain("đã làm rồi");
    expect(text).not.toContain("việc ngoài mảng");

    // (2) Đang chờ anh: 48 giờ và 30 ngày tính, 47 giờ và 31 ngày không; tin cuối của Minh không tính.
    expect(nang).toContain("• Khách đúng 48 giờ · chờ 2 ngày");
    expect(nang).toContain("• Khách đúng 30 ngày · chờ 30 ngày");
    expect(nang).toContain("• Thread cả hai nhãn · chờ 3 ngày");
    expect(nang).not.toContain("Khách 47 giờ");
    expect(nang).not.toContain("Khách quá 30 ngày");
    expect(text).not.toContain("Khách Minh nhắn cuối");
    expect(lines(nang).indexOf("• Khách đúng 30 ngày · chờ 30 ngày")).toBeLessThan(lines(nang).indexOf("• Khách đúng 48 giờ · chờ 2 ngày"));
    expect(bep).toContain("• Chị Bếp nhắn · chờ 4 ngày");
    expect(bep).toContain("• Anh Bếp user · chờ 2 ngày"); // nhãn `bep`, đúng 48 giờ

    // (3) Group im: 5 và 60 ngày tính; 4 ngày, 61 ngày, chưa có tin không.
    expect(nang).toContain("• Nhóm im đúng 5 ngày · im 5 ngày");
    expect(nang).toContain("• Nhóm im đúng 60 ngày · im 60 ngày");
    for (const absent of ["Nhóm im 4 ngày", "Nhóm chết hẳn", "Nhóm chưa có tin"]) expect(text).not.toContain(absent);
    expect(bep).toContain("• Nội bộ Bếp · im 10 ngày");
    expect(bep).toContain("• Nhóm Bếp hai nhãn · im 8 ngày");
    expect(text).not.toContain("Ngoài mảng");

    // (4) Lịch tuần tới.
    expect(nang).toContain("• T5, 17/12 09:00 · khảo sát mặt bằng");
    expect(bep).toContain("• T4, 16/12 15:30 · họp triển khai (chưa tạo lịch)");
    expect(text).not.toContain("hẹn đã qua");
    expect(text).not.toContain("hẹn quá xa");
  });

  it("a thread with tags of both sections appears once, in Nắng; bep + bep-noibo appears once in Bếp", async () => {
    const { text } = await run();
    expect(text.split("Thread cả hai nhãn").length - 1).toBe(2); // một ở việc tồn, một ở chờ anh, cả hai trong Nắng
    expect(text.split("== Bếp ==")[1]).not.toContain("Thread cả hai nhãn");
    expect(text.split("Nhóm Bếp hai nhãn").length - 1).toBe(2); // việc tồn + group im
  });

  it("counts threads, backlog, waiting, quiet and upcoming into the Kuma message and the result", async () => {
    const { w, result } = await run();
    expect(result).toMatchObject({ ok: true, messages: 1, backlog: 3, waiting: 5, quiet: 4, upcoming: 2 });
    expect(w.kuma[0]?.searchParams.get("status")).toBe("up");
    expect(w.kuma[0]?.searchParams.get("msg")).toBe(`threads=${result.threads} backlog=3 waiting=5 quiet=4 upcoming=2 manual=0 msgs=1 event_ok=1 event_fail=0 event_off=0`);
  });

  it("adds the 'Việc anh tự thêm' block after the sections: manual tasks and events, counted in Kuma; Zalo parts untouched", async () => {
    const manual = (id: string, text: string, over: Partial<FakeTask> = {}): FakeTask => task(id, "", text, { thread_id: null, source: "manual", ...over });
    const w = weeklyWorld({
      threads: THREADS,
      messages: MESSAGES,
      tasks: [
        ...TASKS,
        manual("50", "gọi anh Bình chốt sân khấu", { created_at: "2026-12-12T03:00:00.000Z" }),
        manual("51", "gửi hợp đồng ALPHA", { created_at: "2026-12-05T03:00:00.000Z", status: "snoozed", snooze_until: "2026-12-20" }),
        manual("52", "đã xong rồi", { status: "done" }),
        manual("53", "họp ALPHA", { kind: "event", event_start: "2026-12-18T07:00:00.000Z", event_end: "2026-12-18T08:00:00.000Z" }),
      ],
    });
    const result = await runTelegramWeekly(w.deps);
    const text = w.sent.map((s) => s.text).join("\n");
    expect(result).toMatchObject({ ok: true, backlog: 3, upcoming: 2, manual: 3 });
    const at = text.indexOf("== Việc anh tự thêm ==");
    expect(at).toBeGreaterThan(text.indexOf("== Bếp =="));
    const part = text.slice(at);
    expect(part).toContain("Việc còn tồn (2)");
    expect(lines(part).indexOf("• gửi hợp đồng ALPHA · tồn 9 ngày")).toBeLessThan(lines(part).indexOf("• gọi anh Bình chốt sân khấu · tồn 2 ngày"));
    expect(part).toContain("Lịch tuần tới (1)\n• T6, 18/12 14:00 · họp ALPHA (chưa tạo lịch)");
    expect(part).not.toContain("đã xong rồi");
    // Các mảng Nắng/Bếp không nhặt việc manual.
    expect(text.slice(0, at)).not.toContain("gọi anh Bình");
    expect(text.slice(0, at)).not.toContain("họp ALPHA");
    expect(w.kuma[0]?.searchParams.get("msg")).toBe(`threads=${result.threads} backlog=3 waiting=5 quiet=4 upcoming=2 manual=3 msgs=1 event_ok=1 event_fail=0 event_off=0`);
  });

  it("without manual tasks there is no manual block and the old report is unchanged", async () => {
    const { text } = await run();
    expect(text).not.toContain("Việc anh tự thêm");
  });

  it("never shows message text, and logs only counts", async () => {
    const { text } = await run();
    expect(text).not.toContain("BÍ-MẬT");
    const all = logs.join("\n");
    for (const secret of ["BÍ-MẬT", BOT, KEY, "gửi báo giá", "Khách đúng", "Chị Bếp", CHAT, OWNER, "weeklyTOKEN"]) expect(all).not.toContain(secret);
    expect(all).toContain("telegram-weekly sent");
  });

  it("reads the key's scope only: GET requests, no write to the gateway", async () => {
    const { w } = await run();
    expect(w.gateway.state.patches).toEqual([]);
    expect(w.gateway.state.postBatches).toEqual([]);
  });
});

describe("telegram-weekly: edge cases", () => {
  it("with nothing to report every part says 'Không có.' and the job still sends", async () => {
    const w = weeklyWorld({ threads: [], messages: [], tasks: [] });
    const result = await runTelegramWeekly(w.deps);
    expect(result).toMatchObject({ ok: true, backlog: 0, waiting: 0, quiet: 0, upcoming: 0, messages: 1 });
    expect(lines(w.sent[0]!.text).filter((line) => line === "Không có.")).toHaveLength(8);
  });

  it("caps the lists (20 backlog, 15 waiting, 15 quiet) and says how many are left", async () => {
    const threads = [
      ...Array.from({ length: 16 }, (_, i) => thread(`u${i}`, `Khách ${String(i).padStart(2, "0")}`, ["nang"], "user", ago(3 * DAY + i * HOUR))),
      ...Array.from({ length: 17 }, (_, i) => thread(`g${i}`, `Nhóm ${String(i).padStart(2, "0")}`, ["nang"], "group", ago(6 * DAY + i * HOUR))),
    ];
    const messages = threads.filter((t) => t.type === "user").map((t) => msg(t.id, t.last_message_at!, "999"));
    const tasks = Array.from({ length: 25 }, (_, i) => task(String(100 + i), "g0", `việc ${i}`, { created_at: `2026-12-${String(1 + (i % 12)).padStart(2, "0")}T03:00:00.000Z` }));
    const w = weeklyWorld({ threads, messages, tasks });
    const result = await runTelegramWeekly(w.deps);
    const text = w.sent.map((s) => s.text).join("\n");
    expect(result).toMatchObject({ ok: true, backlog: 25, waiting: 16, quiet: 17 });
    expect(lines(text).filter((l) => l.startsWith("• việc "))).toHaveLength(20);
    expect(lines(text).filter((l) => l.includes("· chờ "))).toHaveLength(15);
    expect(lines(text).filter((l) => l.includes("· im "))).toHaveLength(15);
    expect(text).toContain("+5 việc nữa");
    expect(text).toContain("+1 cuộc chat nữa");
    expect(text).toContain("+2 group nữa");
  });

  it("splits a long report into several messages of at most 3900 characters, at line boundaries", async () => {
    const events = Array.from({ length: 40 }, (_, i) => task(String(300 + i), "g0", `hẹn ${"rất dài ".repeat(30)}${i}`, { kind: "event", event_start: "2026-12-16T02:00:00.000Z", event_end: "2026-12-16T03:00:00.000Z" }));
    const w = weeklyWorld({ threads: [thread("g0", "Nhóm", ["nang"], "group", ago(1 * DAY))], tasks: events });
    const result = await runTelegramWeekly(w.deps);
    expect(result.messages).toBeGreaterThan(1);
    expect(w.sent).toHaveLength(result.messages);
    expect(w.sent.every((s) => s.text.length <= 3900)).toBe(true);
    expect(w.sent[0]?.text.split("\n")[0]).toBe("Zalo · tổng kết tuần · T2, 14/12/2026");
    // Mọi hẹn đều còn mặt sau khi tách.
    expect(w.sent.map((s) => s.text).join("\n").split("• T4, 16/12 09:00").length - 1).toBe(40);
  });
});

describe("telegram-weekly: failures", () => {
  it("fails at env naming only the variables, reports down, and calls nothing else", async () => {
    const w = weeklyWorld({ env: { OWNER_UID: "" } });
    const result = await runTelegramWeekly(w.deps);
    expect(result).toMatchObject({ ok: false, stage: "env" });
    expect(w.gateway.state.calls).toEqual([]);
    expect(w.sent).toEqual([]);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("down");
    expect(w.kuma[0]?.searchParams.get("msg")).toBe("failed at env: EnvError");
  });

  it("a gateway failure (key without the tasks right) sends nothing and ends down without the key", async () => {
    const w = weeklyWorld({ threads: [thread("g0", "Nhóm", ["nang"], "group", ago(6 * DAY))], tasksFail: 403 });
    const result = await runTelegramWeekly(w.deps);
    expect(result).toMatchObject({ ok: false, stage: "gateway" });
    expect(w.sent).toEqual([]);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("down");
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("a Telegram failure ends down at telegram without leaking the token", async () => {
    const w = weeklyWorld({ telegramStatus: 500 });
    const result = await runTelegramWeekly(w.deps);
    expect(result).toMatchObject({ ok: false, stage: "telegram" });
    expect(w.kuma[0]?.searchParams.get("msg")).toBe("failed at telegram: TelegramError");
    expect(logs.join("\n")).not.toContain(BOT);
  });

  it("works without a Kuma URL and main() maps ok/failed to exit codes", async () => {
    const ok = weeklyWorld({ env: { WEEKLY_KUMA_PUSH_URL: undefined } });
    expect(await main(ok.deps)).toBe(0);
    expect(ok.kuma).toEqual([]);
    const bad = weeklyWorld({ env: { GATEWAY_URL: "nope" } });
    expect(await main(bad.deps)).toBe(1);
  });
});

describe("mọi chat riêng, group chỉ theo nhãn (spec 2026-12-17 §1)", () => {
  it("chat riêng không nhãn vào mảng Chat riêng (không phần Group im); group không nhãn không bao giờ hiện, kể cả khi gateway trả rộng", async () => {
    const threads = [
      thread("u-tag", "Khách Nắng", ["nang"], "user", "2026-12-10T03:00:00Z"),
      thread("u-free", "Khách Không Nhãn", [], "user", "2026-12-09T03:00:00Z"),
      thread("u-fresh", "Khách Mới Nhắn", [], "user", "2026-12-13T23:00:00Z"),
      thread("g-free", "Group Không Nhãn", [], "group", "2026-12-01T03:00:00Z"),
    ];
    const messages = [
      msg("u-tag", "2026-12-10T03:00:00Z", "uid-khach"),
      msg("u-free", "2026-12-09T03:00:00Z", "uid-khach2"),
      msg("u-fresh", "2026-12-13T23:00:00Z", "uid-khach3"),
    ];
    const tasks = [task("50", "u-free", "Gửi hợp đồng khách lẻ"), task("51", "g-free", "VIEC-GROUP-KHONG-NHAN")];
    const w = weeklyWorld({ threads, messages, tasks });
    // Gateway "rộng": bỏ qua tag/type ở /v1/threads (như thể phạm vi key không lọc gì).
    const inner = w.deps.fetch!;
    const broad = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "gw.test" && url.pathname === "/v1/threads") { url.searchParams.delete("tag"); url.searchParams.delete("type"); }
      return inner(url, init);
    }) as typeof fetch;
    const result = await runTelegramWeekly({ ...w.deps, fetch: broad });
    expect(result.ok).toBe(true);
    const text = w.sent.map((s) => s.text).join("\n");
    const direct = text.slice(text.indexOf("== Chat riêng =="));
    expect(text).toContain("== Chat riêng ==");
    expect(direct).toContain("Gửi hợp đồng khách lẻ");
    expect(direct).toContain("Khách Không Nhãn · chờ 4 ngày");
    expect(direct).not.toContain("Khách Nắng");
    expect(direct).not.toContain("Group im");
    expect(text).not.toContain("Group Không Nhãn");
    expect(text).not.toContain("VIEC-GROUP-KHONG-NHAN");
    // Chỉ đọc tin cuối của chat trong cửa sổ chờ (u-fresh mới nhắn chưa tới 48 giờ: không gọi).
    expect(w.gateway.state.calls.some((c) => c.startsWith("/v1/threads/u-fresh/") || c.startsWith("/v1/threads/g-free/"))).toBe(false);
  });
});

describe("sự kiện và profile (spec 2026-12-17 §3, §4)", () => {
  const T = [thread("s1", "Khách Nắng", ["nang"], "user", "2026-12-10T03:00:00.000Z"), thread("h1", "Khách hoa", ["tiem-hoa"], "group", "2026-12-01T03:00:00.000Z")];
  const M = [msg("s1", "2026-12-10T03:00:00.000Z", "999")];

  it("sent ⇒ one digest.weekly event (summary = the report, dedupe by VN day); 403 ⇒ event_off; network error ⇒ event_fail", async () => {
    const w = weeklyWorld({ threads: T, messages: M });
    expect((await runTelegramWeekly(w.deps)).ok).toBe(true);
    expect(w.gateway.state.events).toHaveLength(1);
    expect(w.gateway.state.events[0]).toMatchObject({
      type: "digest.weekly", source: "telegram-weekly", severity: "info", thread_id: null, title: "Tổng kết tuần · T2, 14/12/2026",
      summary: w.sent[0]!.text, dedupe_key: "digest.weekly:2026-12-14",
    });
    const off = weeklyWorld({ threads: T, messages: M });
    off.gateway.state.eventsFail = 403;
    expect((await runTelegramWeekly(off.deps)).ok).toBe(true);
    expect(off.kuma[0]?.searchParams.get("msg")).toContain("event_ok=0 event_fail=0 event_off=1");
    const down = weeklyWorld({ threads: T, messages: M });
    down.gateway.state.eventsThrow = true;
    expect((await runTelegramWeekly(down.deps)).ok).toBe(true);
    expect(down.kuma[0]?.searchParams.get("msg")).toContain("event_ok=0 event_fail=1 event_off=0");
  });

  it("another profile: its own sections and call; a broken profile stops at stage profile", async () => {
    const hoa = { owner: { name: "Hoa", call: "chị", self: "em", alias: null }, scope_tags: ["tiem-hoa"], digest_sections: [], weekly_sections: [{ title: "Tiệm hoa", tags: ["tiem-hoa"] }], quote: null, reply_style: null };
    const w = weeklyWorld({ threads: T, messages: M, env: { JOBS_PROFILE: JSON.stringify(hoa) } as Partial<typeof ENV> });
    expect((await runTelegramWeekly(w.deps)).ok).toBe(true);
    const text = w.sent[0]!.text;
    expect(text).toContain("== Tiệm hoa ==");
    expect(text).toContain("Đang chờ chị (");
    expect(text).not.toContain("== Nắng ==");
    expect(text).not.toMatch(/\banh\b/);
    const bad = weeklyWorld({ threads: T, messages: M, env: { JOBS_PROFILE: "x/y" } as Partial<typeof ENV> });
    expect(await runTelegramWeekly(bad.deps)).toMatchObject({ ok: false, stage: "profile" });
    expect(bad.kuma[0]?.searchParams.get("msg")).toBe("failed at profile: ProfileError");
  });
});
