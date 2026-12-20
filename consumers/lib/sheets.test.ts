import { describe, expect, it } from "vitest";
import { createFakeSheets, tabOfRange } from "../testing/fakeSheets.js";
import { createSheetsClient, replaceDayRows, type TabHandle } from "./sheets.js";

const SHEET_ID = "sheet_ABCDEFGHIJ1234567890";
/** Tên có nháy đơn và dấu: kiểm luôn cách bọc tên tab trong A1. */
const TAB_NAME = "Báo cáo Zalo của Minh's";
const HEADER = ["Ngày", "Tên"];

function setup(tabs: Parameters<typeof createFakeSheets>[1] = []) {
  const fake = createFakeSheets(SHEET_ID, tabs);
  const client = createSheetsClient({
    spreadsheetId: SHEET_ID,
    tabName: TAB_NAME,
    accessToken: "ya29.test",
    fetch: (async (input: URL | RequestInfo, init?: RequestInit) => fake.handle(new URL(String(input)), init)) as typeof fetch,
  });
  return { fake, client };
}

/** Mọi lời gọi chỉ đụng tab đúng tên và sheetId của nó. */
function expectOnlyAllowedTab(fake: ReturnType<typeof createFakeSheets>) {
  const allowedId = fake.tab(TAB_NAME)?.sheetId;
  for (const call of fake.state.calls) {
    if (call.tabTitle !== undefined) expect(call.tabTitle).toBe(TAB_NAME);
    for (const id of call.sheetIds ?? []) expect(id).toBe(allowedId);
    const range = (call.body as { range?: string } | undefined)?.range;
    if (range) expect(tabOfRange(range)).toBe(TAB_NAME);
  }
}

describe("sheets", () => {
  it("creates the tab with the exact name and writes the header first", async () => {
    const { fake, client } = setup([{ sheetId: 0, title: "Trang tính1", rows: [["10/12/2026", "đừng đụng"]] }]);
    await replaceDayRows(client, "10/12/2026", HEADER, [["10/12/2026", "A"]]);
    expect(fake.tab(TAB_NAME)?.rows).toEqual([HEADER, ["10/12/2026", "A"]]);
    expect(fake.tab("Trang tính1")?.rows).toEqual([["10/12/2026", "đừng đụng"]]);
    expectOnlyAllowedTab(fake);
  });

  it("deletes the day's rows bottom-up, leaves other days and other tabs alone", async () => {
    const { fake, client } = setup([
      { sheetId: 0, title: "Khác", rows: [["10/12/2026"], ["10/12/2026"]] },
      { sheetId: 7, title: TAB_NAME, rows: [HEADER, ["10/12/2026", "cũ1"], ["09/12/2026", "giữ"], ["10/12/2026", "cũ2"], ["10/12/2026", "cũ3"]] },
    ]);
    const removed = await replaceDayRows(client, "10/12/2026", HEADER, [["10/12/2026", "mới"]]);
    expect(removed).toBe(3);
    const deletes = fake.state.calls.filter((c) => c.url.endsWith(":batchUpdate"));
    expect(deletes).toHaveLength(1);
    const ranges = (deletes[0]?.body as { requests: Array<{ deleteDimension: { range: { sheetId: number; startIndex: number; endIndex: number } } }> })
      .requests.map((r) => r.deleteDimension.range);
    expect(ranges).toEqual([
      { sheetId: 7, dimension: "ROWS", startIndex: 3, endIndex: 5 },
      { sheetId: 7, dimension: "ROWS", startIndex: 1, endIndex: 2 },
    ]);
    expect(fake.tab(TAB_NAME)?.rows).toEqual([HEADER, ["09/12/2026", "giữ"], ["10/12/2026", "mới"]]);
    expect(fake.tab("Khác")?.rows).toEqual([["10/12/2026"], ["10/12/2026"]]);
    expectOnlyAllowedTab(fake);
  });

  it("appends with valueInputOption=RAW so formulas stay text", async () => {
    const { fake, client } = setup([{ sheetId: 7, title: TAB_NAME, rows: [HEADER] }]);
    await replaceDayRows(client, "10/12/2026", HEADER, [["10/12/2026", "=IMPORTXML(\"http://x\")"], ["10/12/2026", "+1", "@a", "-2"]]);
    const append = fake.state.calls.find((c) => c.url.includes(":append"));
    expect(new URL(append?.url ?? "").searchParams.get("valueInputOption")).toBe("RAW");
    expect(fake.tab(TAB_NAME)?.rows.at(-2)).toEqual(["10/12/2026", "=IMPORTXML(\"http://x\")"]);
    expectOnlyAllowedTab(fake);
  });

  it("refuses to write with a handle whose sheetId belongs to another tab", async () => {
    const { fake, client } = setup([
      { sheetId: 0, title: "Khác", rows: [["a"], ["b"]] },
      { sheetId: 7, title: TAB_NAME, rows: [HEADER] },
    ]);
    const forged: TabHandle = { sheetId: 0, title: TAB_NAME };
    await expect(client.deleteRows(forged, [0])).rejects.toThrow(/refusing/i);
    await expect(client.appendRows(forged, [["x"]])).rejects.toThrow(/refusing/i);
    await expect(client.appendRows({ sheetId: 7, title: "Khác" } as unknown as TabHandle, [["x"]])).rejects.toThrow(/refusing/i);
    expect(fake.state.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(fake.tab("Khác")?.rows).toEqual([["a"], ["b"]]);
  });

  it("does not leak the access token in errors", async () => {
    const client = createSheetsClient({
      spreadsheetId: SHEET_ID,
      tabName: TAB_NAME,
      accessToken: "ya29.secret-token",
      fetch: (async () => new Response("{}", { status: 403 })) as typeof fetch,
    });
    const error = await client.ensureTab().then(() => new Error("expected a rejection"), (e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("HTTP 403");
    expect((error as Error).message).not.toContain("ya29");
  });

  it("refuses an empty, multi-line or padded tab name before any call", () => {
    for (const tabName of ["", " Báo cáo", "Báo cáo ", "Báo\ncáo", "Báo\tcáo", "x".repeat(101)]) {
      expect(() => createSheetsClient({ spreadsheetId: SHEET_ID, tabName, accessToken: "ya29.test", fetch: (async () => { throw new Error("no call"); }) as typeof fetch }))
        .toThrow(/Invalid tab name/);
    }
  });
});
