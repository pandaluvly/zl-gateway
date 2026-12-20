import { afterEach, describe, expect, it, vi } from "vitest";
import { allGroupsFixture } from "../test/zcaFixtures.js";
import { FakeZaloClient } from "./client.js";
import { ZaloRateLimit } from "./rateLimit.js";

afterEach(() => vi.useRealTimers());

describe("ZaloRateLimit", () => {
  it("batches at twenty and spaces sequential Zalo commands by three seconds", async () => {
    vi.useFakeTimers();
    const client = new FakeZaloClient();
    const limiter = new ZaloRateLimit(client);
    const work = limiter.getGroupInfo(Array.from({ length: 21 }, (_, index) => String(index)));
    await vi.advanceTimersByTimeAsync(2999);
    expect(client.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await work;
    expect(client.calls).toHaveLength(2);
    expect(client.calls[0]?.split(":")[1]?.split(",")).toHaveLength(20);
  });

  it("spaces every issue in an A failure, A retry, B sequence and clears timers", async () => {
    vi.useFakeTimers();
    const client = new FakeZaloClient();
    const issued: Array<{ command: string; at: number }> = [];
    let attempts = 0;
    client.getAllGroups = async () => {
      issued.push({ command: "A", at: Date.now() });
      attempts += 1;
      if (attempts === 1) throw new Error("temporary");
      return allGroupsFixture();
    };
    client.getGroupInfo = async () => {
      issued.push({ command: "B", at: Date.now() });
      return { gridInfoMap: {} };
    };
    const limiter = new ZaloRateLimit(client);
    const first = limiter.getAllGroups();
    const second = limiter.getGroupInfo(["group-1"]);
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(Promise.all([first, second])).resolves.toEqual([allGroupsFixture(), {}]);

    expect(issued.map(({ command }) => command)).toEqual(["A", "A", "B"]);
    for (let i = 1; i < issued.length; i += 1) expect(issued[i]!.at - issued[i - 1]!.at).toBeGreaterThanOrEqual(3_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for a timed-out command to settle before retrying", async () => {
    vi.useFakeTimers();
    const client = new FakeZaloClient();
    const start = Date.now();
    const issued: number[] = [];
    client.getAllGroups = () => {
      issued.push(Date.now() - start);
      if (issued.length > 1) return Promise.resolve(allGroupsFixture());
      return new Promise((resolve) => setTimeout(() => resolve(allGroupsFixture()), 30_000));
    };
    const work = new ZaloRateLimit(client).getAllGroups();
    await vi.advanceTimersByTimeAsync(34_999);
    expect(issued).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    await work;
    expect(issued).toEqual([0, 35_000]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out a command after twenty seconds", async () => {
    vi.useFakeTimers();
    const client = new FakeZaloClient();
    client.getAllGroups = async () => new Promise<Record<string, unknown>>(() => undefined);
    const work = new ZaloRateLimit(client).getAllGroups();
    await vi.advanceTimersByTimeAsync(130_000);
    await expect(work).rejects.toThrow("timed out");
    expect(vi.getTimerCount()).toBe(0);
  });
});
