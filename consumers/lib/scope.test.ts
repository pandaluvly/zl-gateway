import { describe, expect, it } from "vitest";
import { createFakeGateway } from "../testing/fakeGateway.js";
import { createGatewayClient, type GatewayMessage, type GatewayThread } from "./gateway.js";
import { activeDirectThreads, inJobScope, listDirectThreads, listTaggedThreads, loadDirectMessages, loadDirectMessagesWithRaw, loadScopedThreads } from "./scope.js";

const BASE = "http://gw.test";
const KEY = "zg_scope_key";
const t = (id: string, type: "group" | "user", tags: string[], last: string | null = null): GatewayThread => ({ id, type, name: id, tags, member_count: 2, last_message_at: last });
const m = (id: number, thread: string, ts: string): GatewayMessage =>
  ({ msg_id: String(id), thread_id: thread, sender_uid: "u", sender_name: "N", ts, type: "webchat", text: `t${id}`, recalled_at: null });

const THREADS = [
  t("g-nang", "group", ["nang"]),
  t("g-free", "group", [], "2026-12-09T01:00:00Z"),
  t("g-other", "group", ["khac"]),
  t("u-nang", "user", ["nang"], "2026-12-09T01:00:00Z"),
  t("u-free", "user", [], "2026-12-09T01:00:00Z"),
  t("u-old", "user", [], "2026-12-01T00:00:00Z"),
];

/** Gateway "rộng": bỏ qua tag/type, như thể key `--all` không lọc gì. */
function broadClient(fake: ReturnType<typeof createFakeGateway>, asked: string[] = []) {
  return createGatewayClient({
    baseUrl: BASE,
    apiKey: KEY,
    fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(input));
      asked.push(url.pathname + url.search);
      if (url.pathname === "/v1/threads") { url.searchParams.delete("tag"); url.searchParams.delete("type"); }
      return fake.handle(url, init);
    }) as typeof fetch,
  });
}

describe("inJobScope", () => {
  it("mọi chat riêng; group chỉ khi mang nhãn của job", () => {
    const tags = ["nang", "bep"];
    expect(THREADS.filter((thread) => inJobScope(thread, tags)).map((thread) => thread.id)).toEqual(["g-nang", "u-nang", "u-free", "u-old"]);
    expect(inJobScope(t("g", "group", []), [])).toBe(false);
  });
});

describe("đọc thread khi gateway trả rộng", () => {
  it("listTaggedThreads chỉ giữ thread thật sự mang nhãn (và đúng loại nếu hỏi)", async () => {
    const gateway = broadClient(createFakeGateway(BASE, KEY, THREADS, []));
    expect((await listTaggedThreads(gateway, "nang")).map((x) => x.id)).toEqual(["g-nang", "u-nang"]);
    expect((await listTaggedThreads(gateway, "nang", "user")).map((x) => x.id)).toEqual(["u-nang"]);
  });

  it("listDirectThreads chỉ giữ type=user và hỏi gateway type=user, không tag", async () => {
    const asked: string[] = [];
    expect((await listDirectThreads(broadClient(createFakeGateway(BASE, KEY, THREADS, []), asked))).map((x) => x.id)).toEqual(["u-nang", "u-free", "u-old"]);
    expect(asked[0]).toContain("type=user");
    expect(asked[0]).not.toContain("tag=");
  });

  it("loadScopedThreads: nhãn của job + mọi chat riêng; group không nhãn hay nhãn khác bị loại", async () => {
    const scope = await loadScopedThreads(broadClient(createFakeGateway(BASE, KEY, THREADS, [])), ["nang"]);
    expect([...scope.keys()].sort()).toEqual(["g-nang", "u-free", "u-nang", "u-old"]);
  });
});

describe("activeDirectThreads + loadDirectMessages", () => {
  it("chỉ chat riêng có tin cuối từ mốc; đọc tin [since, until) từng chat, bỏ qua group", async () => {
    const active = activeDirectThreads(THREADS, Date.parse("2026-12-09T00:00:00Z"));
    expect(active.map((x) => x.id)).toEqual(["u-nang", "u-free"]);
    const fake = createFakeGateway(BASE, KEY, THREADS, [m(1, "u-free", "2026-12-09T01:00:00Z"), m(2, "u-free", "2026-12-09T03:00:00Z"), m(3, "g-free", "2026-12-09T01:00:00Z")]);
    const gateway = createGatewayClient({ baseUrl: BASE, apiKey: KEY, fetch: (async (input: URL | RequestInfo, init?: RequestInit) => fake.handle(new URL(String(input)), init)) as typeof fetch });
    const got = await loadDirectMessages(gateway, [...active, THREADS[1]!], "2026-12-09T00:00:00.000Z", "2026-12-09T02:00:00.000Z");
    expect(got.map((x) => x.msg_id)).toEqual(["1"]);
    expect(fake.state.calls.some((c) => c.startsWith("/v1/threads/g-free/"))).toBe(false);
    const raw = await loadDirectMessagesWithRaw(gateway, [THREADS[1]!, THREADS[4]!], "2026-12-09T00:00:00.000Z");
    expect(raw.map((x) => x.msg_id)).toEqual(["1", "2"]);
    expect(fake.state.calls.at(-1)).toContain("include=raw");
  });
});
