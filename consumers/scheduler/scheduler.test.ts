import { describe, expect, it, vi } from "vitest";
import { createScheduler } from "./main.js";
import { FailureCounter, jobsOf, minutesSince, parseScheduleEnv, vnMinute, type Job } from "./schedule.js";

const at = (iso: string): number => Date.parse(iso);
const dueAt = (iso: string, env: Record<string, string> = {}): string[] =>
  jobsOf(parseScheduleEnv(env)).filter((job) => job.due(vnMinute(at(iso)))).map((job) => job.name);

describe("schedule (giờ Việt Nam)", () => {
  it("runs each job at the same time as the Coolify schedule", () => {
    expect(dueAt("2027-01-02T07:00:00+07:00")).toEqual(["telegram-alert", "telegram-bot", "telegram-digest"]);
    expect(dueAt("2027-01-02T07:01:00+07:00")).toEqual(["telegram-bot"]);
    expect(dueAt("2027-01-02T21:00:00+07:00")).toEqual(["telegram-alert", "telegram-bot", "telegram-evening"]);
    // 04/01/2027 là thứ hai.
    expect(dueAt("2027-01-04T07:15:00+07:00")).toEqual(["telegram-alert", "telegram-bot", "telegram-weekly"]);
    expect(dueAt("2027-01-05T07:15:00+07:00")).toEqual(["telegram-alert", "telegram-bot"]);
  });

  it("takes other times and turns jobs off; an empty value means the default", () => {
    expect(dueAt("2027-01-02T08:30:00+07:00", { JOBS_DIGEST_AT: "08:30", JOBS_OFF: "telegram-bot, telegram-alert" })).toEqual(["telegram-digest"]);
    expect(dueAt("2027-01-02T07:00:00+07:00", { JOBS_DIGEST_AT: "", JOBS_OFF: "" })).toContain("telegram-digest");
  });

  it("names the variable that is wrong, not its value", () => {
    expect(() => parseScheduleEnv({ JOBS_DIGEST_AT: "7h sáng" })).toThrow(/^Biến sai dạng: JOBS_DIGEST_AT$/);
    expect(() => parseScheduleEnv({ JOBS_OFF: "telegram-alrt" })).toThrow("JOBS_OFF");
  });

  it("leaves the bot to the gateway when the gateway polls the same bot", () => {
    const names = (env: Record<string, string>) => jobsOf(parseScheduleEnv(env)).map((job) => job.name);
    expect(names({ CONFIRM_CHANNEL: "telegram" })).not.toContain("telegram-bot");
    expect(names({ CONFIRM_CHANNEL: "telegram", CONFIRM_OWN_BOT: "1" })).toContain("telegram-bot");
    expect(names({ CONFIRM_CHANNEL: "telegram", CONFIRM_TELEGRAM_RECEIVE: "relay" })).toContain("telegram-bot");
    expect(names({ CONFIRM_CHANNEL: "cli" })).toContain("telegram-bot");
  });
});

describe("minutesSince", () => {
  it("returns every minute once, also when a tick is late, and does not catch up after a long sleep", () => {
    const start = at("2027-01-02T00:00:10Z");
    expect(minutesSince(start, at("2027-01-02T00:00:55Z"))).toEqual([]);
    expect(minutesSince(start, at("2027-01-02T00:02:01Z"))).toEqual([at("2027-01-02T00:01:00Z"), at("2027-01-02T00:02:00Z")]);
    expect(minutesSince(start, at("2027-01-02T05:00:01Z"))).toHaveLength(3);
    // Đồng hồ máy bị chỉnh lùi.
    expect(minutesSince(start, at("2027-01-01T23:00:00Z"))).toEqual([]);
  });
});

describe("FailureCounter", () => {
  it("reports once per failing streak", () => {
    const counter = new FailureCounter();
    const job = { name: "telegram-alert", failLimit: 2 } as const;
    expect([false, false, false, true, false, false].map((ok) => counter.record(job, ok))).toEqual([false, true, false, false, false, true]);
  });
});

describe("createScheduler", () => {
  const job = (name: Job["name"], failLimit = 1): Job => ({ name, due: () => true, timeoutMs: 1, failLimit });

  it("does not start a job that is still running, and keeps the others going", async () => {
    let release = (): void => undefined;
    const run = vi.fn((item: Job) => item.name === "telegram-bot" ? new Promise<boolean>((resolve) => { release = () => { resolve(true); }; }) : Promise.resolve(true));
    const tick = createScheduler([job("telegram-bot"), job("telegram-alert")], run, () => Promise.resolve(), 0);
    const first = tick(60_000);
    await first[1];
    await Promise.all(tick(120_000));
    expect(run.mock.calls.map(([item]) => item.name)).toEqual(["telegram-bot", "telegram-alert", "telegram-alert"]);
    release();
    await first[0];
    tick(180_000);
    expect(run).toHaveBeenCalledTimes(5);
    // Cùng một phút thì không chạy lần nữa.
    expect(tick(180_500)).toEqual([]);
  });

  it("reports a failing job and survives a report that fails", async () => {
    const onFailing = vi.fn(() => Promise.reject(new Error("no network")));
    const tick = createScheduler([job("telegram-digest")], () => Promise.reject(new Error("boom")), onFailing, 0);
    await Promise.all(tick(60_000));
    await Promise.all(tick(120_000));
    expect(onFailing).toHaveBeenCalledTimes(1);
  });
});
