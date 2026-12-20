import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayMessage, GatewayThread } from "../lib/gateway.js";
import { STS_URL } from "../lib/google.js";
import { createFakeGateway } from "../testing/fakeGateway.js";
import { createFakeSheets } from "../testing/fakeSheets.js";
import { TEST_PROFILE, TEST_PROFILE_ENV, TEST_SHEET } from "../testing/profile.js";
import { main, runSheetDaily, type JobDeps } from "./main.js";
import { HEADER, SUMMARY_FAILED } from "./report.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SHEET_ID = "TEST_SPREADSHEET_ID_0123456789abcdefghijklmn";
const GW = "http://gw.test";
const KEY = "zg_sheet_test_key";
const KUMA = "http://kuma.test:3001/api/push/pushTOKEN123?status=up&msg=OK";
const NOW = new Date("2026-12-10T00:30:00.000Z");
const TAB_NAME = TEST_SHEET.tab;

const ENV = {
  GATEWAY_URL: GW,
  GATEWAY_API_KEY: KEY,
  CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test",
  GOOGLE_WIF_PRIVATE_KEY: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }).toString()).toString("base64"),
  GOOGLE_WIF_AUDIENCE: "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider",
  GOOGLE_WIF_ISSUER: "https://gateway.example.com/wif",
  GOOGLE_WIF_KID: "test-kid",
  GOOGLE_SA_EMAIL: "sheet-writer@my-project.iam.gserviceaccount.com",
  SHEET_DAILY_ID: SHEET_ID,
  KUMA_PUSH_URL: KUMA,
  JOBS_PROFILE: TEST_PROFILE_ENV,
};

const thread = (id: string, name: string, tags: string[], last: string | null, type = "group"): GatewayThread =>
  ({ id, type, name, tags, member_count: 5, last_message_at: last });
let seq = 100;
const msg = (threadId: string, ts: string, sender: string, text: string | null, type = "webchat"): GatewayMessage =>
  ({ msg_id: String(seq++), thread_id: threadId, sender_uid: `uid-${sender}`, sender_name: sender, ts, type, text, recalled_at: null });

const THREADS = [
  thread("g1", "Bếp Khách Alpha", ["bep", "bep-noibo"], "2026-12-10T00:10:00.000Z"),
  thread("g2", "Bếp Kế toán Beta", ["bep-noibo"], "2026-12-09T08:00:00.000Z"),
  thread("g3", "Bếp Im Gamma", ["bep"], "2026-11-30T03:00:00.000Z"),
  thread("g4", "Bếp Mới Delta", ["bep"], null),
  thread("u1", "Chat riêng Epsilon", ["bep"], "2026-12-09T09:00:00.000Z", "user"),
];
const MESSAGES = [
  msg("g1", "2026-12-09T02:00:00Z", "Chị Hoa", "Gửi giúp em báo giá lô SECRET-CONTENT"),
  msg("g1", "2026-12-09T03:00:00Z", "Anh Tuấn", null, "chat.photo"),
  msg("g1", "2026-12-09T05:00:00Z", "Chị Hoa", "=HYPERLINK(\"http://evil\")"),
  msg("g1", "2026-12-10T00:10:00Z", "Chị Hoa", "Anh xem rồi trả lời em nhé"),
  msg("g2", "2026-12-09T08:00:00Z", "Kế toán Lan", "Đã chuyển khoản"),
  msg("g3", "2026-11-29T00:00:00Z", "Ông Ba", "tin cũ hơn"),
  msg("g3", "2026-11-30T03:00:00Z", "Ông Ba", "Cảm ơn"),
  msg("u1", "2026-12-09T09:00:00Z", "Người riêng", "tin chat riêng"),
];

type Env = typeof ENV;

function world(options: { env?: Partial<Env>; gatewayFail?: number } = {}) {
  const gateway = createFakeGateway(GW, KEY, THREADS, MESSAGES);
  if (options.gatewayFail) gateway.state.fail = options.gatewayFail;
  const sheets = createFakeSheets(SHEET_ID, [{ sheetId: 0, title: "Trang tính1", rows: [["10/12/2026", "đừng đụng"]] }]);
  const kuma: URL[] = [];
  const subjects: string[] = [];
  const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.toString() === STS_URL) {
      const jwt = (JSON.parse(String(init?.body)) as { subjectToken: string }).subjectToken;
      subjects.push((JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as { sub: string }).sub);
    }
    if (gateway.handles(url)) return gateway.handle(url, init);
    if (sheets.handles(url)) {
      if ((init?.headers as Record<string, string>).authorization !== "Bearer ya29.sheets") return new Response("{}", { status: 401 });
      return sheets.handle(url, init);
    }
    if (url.toString() === STS_URL) return new Response(JSON.stringify({ access_token: "sts-token" }));
    if (url.hostname === "iamcredentials.googleapis.com") return new Response(JSON.stringify({ accessToken: "ya29.sheets" }));
    if (url.hostname === "kuma.test") { kuma.push(url); return new Response("{\"ok\":true}"); }
    throw new Error(`unexpected fetch ${url.hostname}`);
  }) as typeof fetch;
  return { gateway, sheets, kuma, subjects, fetchMock, env: { ...ENV, ...options.env } as Record<string, string | undefined> };
}

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { logs.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });

const deps = (w: ReturnType<typeof world>, summarize: JobDeps["summarize"]): JobDeps =>
  ({ env: w.env, fetch: w.fetchMock, summarize, now: () => NOW });

describe("sheet-daily job", () => {
  it("writes one row per group, and the same set when run twice the same day", async () => {
    const w = world();
    const prompts: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const summarize = async (prompt: string) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      prompts.push(prompt);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return "Hai bên trao đổi báo giá; Chị Hoa đang chờ anh Tuấn trả lời.";
    };

    const first = await runSheetDaily(deps(w, summarize));
    expect(first).toMatchObject({ ok: true, groups: 4, messages: 5, summaryFailures: 0 });
    const afterFirst = structuredClone(w.sheets.tab(TAB_NAME)?.rows);

    const second = await runSheetDaily(deps(w, summarize));
    expect(second.ok).toBe(true);
    const rows = w.sheets.tab(TAB_NAME)?.rows ?? [];
    expect(rows).toEqual(afterFirst);
    expect(rows[0]).toEqual([...HEADER]);
    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row[2])).toEqual(["Tên group", "Bếp Khách Alpha", "Bếp Kế toán Beta", "Bếp Mới Delta", "Bếp Im Gamma"]);
    expect(rows[1]).toEqual([
      "10/12/2026", "bep, bep-noibo", "Bếp Khách Alpha", 4, "Chị Hoa (3), Anh Tuấn (1)", "10/12/2026 07:10", "Chị Hoa",
      "Anh xem rồi trả lời em nhé", 0, "", "Hai bên trao đổi báo giá; Chị Hoa đang chờ anh Tuấn trả lời.",
    ]);
    expect(rows[4]?.slice(3)).toEqual([0, "", "30/11/2026 10:00", "Ông Ba", "Cảm ơn", 9, "IM > 7 NGÀY", ""]);
    expect(w.sheets.tab("Trang tính1")?.rows).toEqual([["10/12/2026", "đừng đụng"]]);

    // Claude: tuần tự, mỗi group có tin mới đúng một lần mỗi lượt chạy, chỉ tin của group đó.
    expect(maxRunning).toBe(1);
    expect(prompts).toHaveLength(4);
    expect(prompts[0]).toContain("09:00 Chị Hoa: Gửi giúp em báo giá");
    expect(prompts[0]).toContain("10:00 Anh Tuấn: [ảnh]");
    expect(prompts[0]).not.toContain("Đã chuyển khoản");
    expect(prompts.join("\n")).not.toContain("tin chat riêng");

    expect(w.kuma).toHaveLength(2);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("up");
    expect(w.kuma[0]?.searchParams.get("msg")).toBe("groups=4 msgs=5 sum_fail=0");
    expect(w.kuma[0]?.pathname).toBe("/api/push/pushTOKEN123");
  });

  it("still writes the stats rows when Claude fails", async () => {
    const w = world();
    let call = 0;
    const result = await runSheetDaily(deps(w, async () => { call += 1; if (call === 1) throw new Error("spawn"); return null; }));
    expect(result).toMatchObject({ ok: true, summaryFailures: 2 });
    const rows = w.sheets.tab(TAB_NAME)?.rows ?? [];
    expect(rows[1]?.[10]).toBe(SUMMARY_FAILED);
    expect(rows[2]?.[10]).toBe(SUMMARY_FAILED);
    expect(rows[3]?.[10]).toBe("");
    expect(w.kuma[0]?.searchParams.get("msg")).toBe("groups=4 msgs=5 sum_fail=2");
  });

  it("pushes down and exits 1 when the gateway returns 500, without touching the Sheet", async () => {
    const w = world({ gatewayFail: 500 });
    const code = await main(deps(w, async () => "x"));
    expect(code).toBe(1);
    expect(w.sheets.state.calls).toEqual([]);
    expect(w.kuma).toHaveLength(1);
    expect(w.kuma[0]?.searchParams.get("status")).toBe("down");
    expect(w.kuma[0]?.searchParams.get("msg")).toBe("failed at gateway: GatewayError");
  });

  it("pushes down and exits 1 on invalid env, naming only the variables", async () => {
    const w = world({ env: { GOOGLE_SA_EMAIL: "someone@gmail.com", GATEWAY_API_KEY: "" } });
    expect(await main(deps(w, async () => "x"))).toBe(1);
    expect(w.kuma[0]?.searchParams.get("msg")).toBe("failed at env: EnvError");
    const out = logs.join("\n");
    expect(out).toContain("GOOGLE_SA_EMAIL");
    expect(out).toContain("GATEWAY_API_KEY");
    expect(out).not.toContain("someone@gmail.com");
  });

  it("never logs message content, people, group names or secrets", async () => {
    const w = world();
    await runSheetDaily(deps(w, async () => "Tóm tắt riêng tư"));
    const out = logs.join("\n");
    expect(out).not.toBe("");
    for (const secretish of ["SECRET-CONTENT", "Chị Hoa", "Alpha", "Tóm tắt riêng tư", KEY, "pushTOKEN123", "ya29", "sts-token", "sk-ant"]) {
      expect(out).not.toContain(secretish);
    }
  });

  it("signs the WIF JWT with subject sheet-daily, or GOOGLE_WIF_SUBJECT_SHEET when set", async () => {
    const plain = world();
    expect((await runSheetDaily(deps(plain, async () => "x"))).ok).toBe(true);
    expect(plain.subjects).toEqual(["sheet-daily"]);
    const renamed = world({ env: { GOOGLE_WIF_SUBJECT_SHEET: "old-job-name" } as Partial<Env> });
    expect((await runSheetDaily(deps(renamed, async () => "x"))).ok).toBe(true);
    expect(renamed.subjects).toEqual(["old-job-name"]);
  });

  it("uses the tags, tab and summary instruction of the profile", async () => {
    const w = world();
    const prompts: string[] = [];
    const profile = { ...TEST_PROFILE, sheet_daily: { tags: ["bep-noibo"], tab: "Kế toán hằng ngày", summary: "Tóm tắt một câu về tiền." } };
    const result = await runSheetDaily({ ...deps(w, async (prompt) => { prompts.push(prompt); return "x"; }), profile });
    expect(result).toMatchObject({ ok: true, groups: 2 });
    expect(w.sheets.tab(TAB_NAME)).toBeUndefined();
    expect(w.sheets.tab("Kế toán hằng ngày")?.rows.map((row) => row[2])).toEqual(["Tên group", "Bếp Khách Alpha", "Bếp Kế toán Beta"]);
    expect(prompts[0]).toContain("Tóm tắt một câu về tiền.");
  });

  it("stops at stage profile, before any call, when JOBS_PROFILE is unset or has no sheet_daily", async () => {
    for (const env of [{ JOBS_PROFILE: "" }, { JOBS_PROFILE: JSON.stringify({ ...TEST_PROFILE, sheet_daily: null }) }]) {
      const w = world({ env: env as Partial<Env> });
      const result = await runSheetDaily(deps(w, async () => "x"));
      expect(result).toMatchObject({ ok: false, stage: "profile" });
      expect(w.gateway.state.calls).toEqual([]);
      expect(w.sheets.state.calls).toEqual([]);
      expect(w.kuma[0]?.searchParams.get("msg")).toBe("failed at profile: ProfileError");
    }
  });
});
