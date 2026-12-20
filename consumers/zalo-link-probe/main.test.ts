import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayMessage, GatewayThread } from "../lib/gateway.js";
import { createFakeGateway } from "../testing/fakeGateway.js";
import { EnvError, parseEnv, runLinkProbe, type JobDeps } from "./main.js";

const GW = "http://gw.test";
const KEY = "zg_alert_probe_key";
const KUMA = "http://kuma.test:3001/api/push/pushTOKEN123?status=up&msg=OK";
const NOW = new Date("2026-12-17T20:10:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const ENV = { GATEWAY_URL: GW, ALERT_GATEWAY_API_KEY: KEY, PROBE_KUMA_PUSH_URL: KUMA };

type Msg = GatewayMessage & { attachment?: Record<string, unknown> | null };
let seq = 1000;
const media = (ageDays: number, host: string, over: Partial<Msg> = {}): Msg => ({
  msg_id: String(seq++), thread_id: "t1", sender_uid: "u", sender_name: "KHACH-BI-MAT", ts: new Date(NOW.getTime() - ageDays * DAY).toISOString(),
  type: "chat.photo", text: null, recalled_at: null, attachment: { href: `https://${host}/SIGNED-${seq}.jpg?sig=SECRET` }, ...over,
});
const THREADS: GatewayThread[] = [{ id: "t1", type: "group", name: "Nhóm", tags: [], member_count: 3, last_message_at: null }];

function world(messages: Msg[], options: { linkStatus?: (url: URL) => number; gatewayFail?: number } = {}) {
  const gateway = createFakeGateway(GW, KEY, THREADS, messages, 500);
  if (options.gatewayFail) gateway.state.fail = options.gatewayFail;
  const kuma: URL[] = [];
  const links: { url: string; range: string | undefined }[] = [];
  const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (gateway.handles(url)) return gateway.handle(url, init);
    if (url.hostname === "kuma.test") { kuma.push(url); return new Response("{\"ok\":true}"); }
    links.push({ url: url.toString(), range: (init?.headers as Record<string, string> | undefined)?.range });
    return new Response(null, { status: options.linkStatus?.(url) ?? 206 });
  }) as typeof fetch;
  return { gateway, kuma, links, deps: { env: ENV, fetch: fetchMock, now: () => NOW, retryDelayMs: 0 } satisfies JobDeps };
}

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "warn").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { logs.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe("parseEnv", () => {
  it("chỉ nêu tên biến sai; Kuma tuỳ chọn", () => {
    expect(parseEnv({ ...ENV, PROBE_KUMA_PUSH_URL: undefined }).PROBE_KUMA_PUSH_URL).toBeUndefined();
    try {
      parseEnv({ GATEWAY_URL: GW, ALERT_GATEWAY_API_KEY: "sk_SECRETVALUE" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(EnvError);
      expect((error as EnvError).keys).toEqual(["ALERT_GATEWAY_API_KEY"]);
      expect((error as Error).message).not.toContain("SECRETVALUE");
    }
  });
});

describe("zalo-link-probe", () => {
  it("lấy tối đa 5 tin mỗi mốc, kiểm bằng Range bytes=0-0, đếm còn/chết; log đúng một dòng số đếm; Kuma up", async () => {
    const messages = [
      ...Array.from({ length: 7 }, (_, i) => media(1.5 + i * 0.01, "photo.zdn.vn")), // mốc 1: 7 tin ⇒ kiểm 5
      media(3.5, "f.dlfl.vn", { type: "share.file" }), media(3.6, "dead.zdn.vn"), // mốc 3: 1 còn, 1 chết
      media(3.7, "photo.zdn.vn", { type: "webchat" }), // không phải ảnh/file
      media(3.8, "evil.example"), // host lạ: không chọn, không gọi
      media(180.5, "old.zdn.vn"), // mốc 180: chết
      media(2.5, "photo.zdn.vn"), // giữa hai mốc: không thuộc mốc nào
    ];
    const w = world(messages, { linkStatus: (url) => (url.hostname.startsWith("dead") || url.hostname.startsWith("old") ? 404 : 206) });
    const result = await runLinkProbe(w.deps);
    expect(result.ok).toBe(true);
    expect(result.buckets["1"]).toEqual({ checked: 5, alive: 5 });
    expect(result.buckets["3"]).toEqual({ checked: 2, alive: 1 });
    expect(result.buckets["180"]).toEqual({ checked: 1, alive: 0 });
    expect(result.buckets["7"]).toEqual({ checked: 0, alive: 0 });
    expect(w.links).toHaveLength(8);
    expect(w.links.every((l) => l.range === "bytes=0-0")).toBe(true);
    expect(w.links.some((l) => l.url.includes("evil.example"))).toBe(false);
    // Gateway: chỉ GET /v1/messages theo since, không theo nhãn, không ghi gì.
    expect(w.gateway.state.calls.every((c) => c.startsWith("/v1/messages?since="))).toBe(true);
    expect(w.gateway.state.postBatches).toEqual([]);
    // Đúng một dòng log, JSON, chỉ số đếm.
    expect(logs).toHaveLength(1);
    const line = JSON.parse(logs[0]!) as { msg: string; buckets: Record<string, { checked: number; alive: number }> };
    expect(line.msg).toBe("zalo-link-probe");
    expect(line.buckets["3"]).toEqual({ checked: 2, alive: 1 });
    for (const secret of ["SIGNED", "SECRET", "zdn.vn", "dlfl", "KHACH-BI-MAT", KEY]) expect(logs[0]).not.toContain(secret);
    expect(w.kuma).toHaveLength(1);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("up");
    expect(w.kuma[0]?.searchParams.get("msg")).toBe("1d=5/5 3d=1/2 7d=0/0 14d=0/0 21d=0/0 30d=0/0 45d=0/0 60d=0/0 90d=0/0 120d=0/0 180d=0/1");
  });

  it("đọc tối đa 4 trang mỗi mốc khi chưa đủ mẫu, dừng sớm khi trang đã qua khỏi mốc", async () => {
    // 2.000 tin chữ trong mốc 1 rồi một ảnh: 4 trang × 500 chưa tới ảnh ⇒ mốc 1 không có mẫu, không đọc trang thứ 5.
    const texts = Array.from({ length: 2000 }, (_, i) => media(1.9 - i * 0.0001, "photo.zdn.vn", { type: "webchat" }));
    const w = world([...texts, media(1.1, "photo.zdn.vn")]);
    const result = await runLinkProbe(w.deps);
    expect(result.buckets["1"]).toEqual({ checked: 0, alive: 0 });
    const since1 = new Date(NOW.getTime() - 2 * DAY).toISOString().replace(/:/g, "%3A");
    expect(w.gateway.state.calls.filter((c) => c.includes(`since=${since1}`))).toHaveLength(4);
  });

  it("gateway lỗi ⇒ ok false, Kuma down, không log link", async () => {
    const w = world([media(1.5, "photo.zdn.vn")], { gatewayFail: 500 });
    const result = await runLinkProbe(w.deps);
    expect(result).toMatchObject({ ok: false, stage: "gateway" });
    expect(w.kuma[0]?.searchParams.get("status")).toBe("down");
    expect(w.kuma[0]?.searchParams.get("msg")).toBe("failed at gateway: GatewayError");
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("thiếu env ⇒ ok false ở bước env, không gọi gateway", async () => {
    const w = world([]);
    const result = await runLinkProbe({ ...w.deps, env: { PROBE_KUMA_PUSH_URL: KUMA } });
    expect(result).toMatchObject({ ok: false, stage: "env" });
    expect(w.gateway.state.calls).toEqual([]);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("down");
  });
});
