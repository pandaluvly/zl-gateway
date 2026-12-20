// Sheets API v4 bằng fetch. CHỈ được đụng MỘT tab: tên tab cố định lúc tạo client (từ profile, `sheet_daily.tab`),
// không hàm nào nhận tên tab khác, và mọi thao tác ghi kiểm lại sheetId thuộc đúng tab đó trước khi gửi.
import type { FetchFn } from "./gateway.js";

const API = "https://sheets.googleapis.com/v4/spreadsheets";

export class SheetsError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SheetsError";
  }
}

/** Chỉ tạo được bằng `ensureTab`; giữ sheetId đã đối chiếu với tên tab của client. */
export type TabHandle = Readonly<{ sheetId: number; title: string }>;

export type Cell = string | number;

export type SheetsOptions = Readonly<{
  spreadsheetId: string;
  /** Tab duy nhất client được đọc, ghi. */
  tabName: string;
  accessToken: string;
  fetch?: FetchFn;
  timeoutMs?: number;
}>;

type SheetProps = { sheetId: number; title: string };

export function createSheetsClient(options: SheetsOptions) {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!/^[A-Za-z0-9_-]{10,100}$/.test(options.spreadsheetId)) throw new SheetsError("Invalid spreadsheet id");
  const TAB_NAME = options.tabName;
  if (!/^[^\p{Cc}]{1,100}$/u.test(TAB_NAME) || TAB_NAME.trim() !== TAB_NAME) throw new SheetsError("Invalid tab name");
  const root = `${API}/${options.spreadsheetId}`;
  /** A1 có tên tab: luôn bọc nháy đơn, nháy đơn trong tên nhân đôi. */
  const a1 = (range: string): string => `'${TAB_NAME.replace(/'/g, "''")}'!${range}`;

  async function call(step: string, url: string, init: { method?: string; body?: unknown } = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(url, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${options.accessToken}`,
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new SheetsError(`Sheets ${step} failed: network error or timeout`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SheetsError(`Sheets ${step} failed: HTTP ${response.status}`, response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new SheetsError(`Sheets ${step} returned invalid JSON`);
    }
  }

  async function listSheets(): Promise<SheetProps[]> {
    const body = await call("metadata", `${root}?fields=${encodeURIComponent("sheets.properties(sheetId,title)")}`) as
      { sheets?: Array<{ properties?: { sheetId?: unknown; title?: unknown } }> };
    return (body.sheets ?? [])
      .map((sheet) => sheet.properties)
      .filter((p): p is SheetProps => typeof p?.sheetId === "number" && typeof p.title === "string");
  }

  /** Kiểm lại ngay trước khi ghi: handle đúng tên, và sheetId hiện vẫn là của tab đó. */
  async function assertTab(tab: TabHandle): Promise<void> {
    if (tab.title !== TAB_NAME) throw new SheetsError("Refusing to write outside the allowed tab");
    const current = (await listSheets()).find((sheet) => sheet.title === TAB_NAME);
    if (!current || current.sheetId !== tab.sheetId) throw new SheetsError("Allowed tab changed; refusing to write");
  }

  async function ensureTab(): Promise<{ tab: TabHandle; created: boolean }> {
    const existing = (await listSheets()).find((sheet) => sheet.title === TAB_NAME);
    if (existing) return { tab: { sheetId: existing.sheetId, title: TAB_NAME }, created: false };
    const body = await call("addSheet", `${root}:batchUpdate`, {
      method: "POST",
      body: { requests: [{ addSheet: { properties: { title: TAB_NAME } } }] },
    }) as { replies?: Array<{ addSheet?: { properties?: { sheetId?: unknown; title?: unknown } } }> };
    const props = body.replies?.[0]?.addSheet?.properties;
    if (typeof props?.sheetId !== "number" || props.title !== TAB_NAME) throw new SheetsError("addSheet returned an unexpected shape");
    return { tab: { sheetId: props.sheetId, title: TAB_NAME }, created: true };
  }

  /** Giá trị cột A (dòng 1 là phần tử 0); ô trống là "". */
  async function readColumnA(tab: TabHandle): Promise<string[]> {
    if (tab.title !== TAB_NAME) throw new SheetsError("Refusing to read outside the allowed tab");
    const body = await call("read", `${root}/values/${encodeURIComponent(a1("A:A"))}?majorDimension=ROWS`) as { values?: unknown[][] };
    return (body.values ?? []).map((row) => (Array.isArray(row) && row[0] !== undefined ? String(row[0]) : ""));
  }

  /** Xoá các dòng (chỉ số 0 = dòng 1), từ dưới lên để chỉ số phía trên không bị dịch. */
  async function deleteRows(tab: TabHandle, rowIndexes: readonly number[]): Promise<void> {
    const sorted = [...new Set(rowIndexes)].sort((a, b) => b - a);
    if (sorted.length === 0) return;
    if (sorted.some((i) => !Number.isInteger(i) || i < 0)) throw new SheetsError("Invalid row index");
    await assertTab(tab);
    // Gộp các dòng liền nhau thành một khoảng; requests chạy tuần tự theo thứ tự, khoảng dưới cùng trước.
    const ranges: Array<[number, number]> = [];
    for (const index of sorted) {
      const last = ranges.at(-1);
      if (last && last[0] === index + 1) last[0] = index;
      else ranges.push([index, index + 1]);
    }
    await call("deleteRows", `${root}:batchUpdate`, {
      method: "POST",
      body: {
        requests: ranges.map(([startIndex, endIndex]) => ({
          deleteDimension: { range: { sheetId: tab.sheetId, dimension: "ROWS", startIndex, endIndex } },
        })),
      },
    });
  }

  /** RAW: Sheets không hiểu `=`, `+`, `-`, `@` đầu ô là công thức (chống formula injection). */
  async function appendRows(tab: TabHandle, rows: readonly (readonly Cell[])[]): Promise<void> {
    if (rows.length === 0) return;
    await assertTab(tab);
    const query = "valueInputOption=RAW&insertDataOption=INSERT_ROWS";
    await call("append", `${root}/values/${encodeURIComponent(a1("A1"))}:append?${query}`, {
      method: "POST",
      body: { range: a1("A1"), majorDimension: "ROWS", values: rows },
    });
  }

  return { ensureTab, readColumnA, deleteRows, appendRows };
}

export type SheetsClient = ReturnType<typeof createSheetsClient>;

/**
 * Idempotent: xoá mọi dòng có cột A = `day` rồi ghi bộ dòng mới. Tab mới hoặc trống thì ghi dòng tiêu đề trước.
 * Trả số dòng cũ đã xoá.
 */
export async function replaceDayRows(client: SheetsClient, day: string, header: readonly string[], rows: readonly (readonly Cell[])[]): Promise<number> {
  const { tab } = await client.ensureTab();
  const columnA = await client.readColumnA(tab);
  const stale = columnA.flatMap((value, index) => (value === day ? [index] : []));
  await client.deleteRows(tab, stale);
  // Sau khi xoá mà tab không còn gì (tab mới, hoặc chỉ có dòng của hôm nay) thì ghi lại tiêu đề.
  const hasOtherRows = columnA.some((value) => value !== "" && value !== day);
  await client.appendRows(tab, hasOtherRows ? rows : [header, ...rows]);
  return stale.length;
}
