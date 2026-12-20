// Sheets API v4 giả trong bộ nhớ, chỉ đủ các đường job dùng. Chỉ cho test.
export type FakeCall = { method: string; url: string; body: unknown; tabTitle?: string; sheetIds?: number[] };
type Tab = { sheetId: number; title: string; rows: unknown[][] };

export const SHEETS_ROOT = "https://sheets.googleapis.com/v4/spreadsheets/";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** `'Tên tab'!A1` ⇒ `Tên tab` */
export function tabOfRange(range: string): string {
  const match = /^'((?:[^']|'')*)'!/.exec(range);
  if (!match?.[1]) throw new Error(`Unquoted range: ${range}`);
  return match[1].replace(/''/g, "'");
}

export function createFakeSheets(spreadsheetId: string, tabs: Tab[] = []) {
  const state = { tabs: tabs.map((tab) => ({ ...tab, rows: tab.rows.map((row) => [...row]) })), calls: [] as FakeCall[], nextId: 1000 };
  const root = `${SHEETS_ROOT}${spreadsheetId}`;

  const handle = async (url: URL, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) as unknown : undefined;
    const call: FakeCall = { method, url: url.toString(), body };
    state.calls.push(call);
    const path = decodeURIComponent(url.pathname);
    const rootPath = new URL(root).pathname;

    if (method === "GET" && path === rootPath) {
      return json(200, { sheets: state.tabs.map(({ sheetId, title }) => ({ properties: { sheetId, title } })) });
    }
    if (method === "POST" && path === `${rootPath}:batchUpdate`) {
      const requests = (body as { requests: Array<Record<string, { properties?: { title: string }; range?: { sheetId: number; startIndex: number; endIndex: number } }>> }).requests;
      const replies: unknown[] = [];
      call.sheetIds = [];
      for (const request of requests) {
        if (request.addSheet?.properties) {
          const tab = { sheetId: state.nextId++, title: request.addSheet.properties.title, rows: [] };
          state.tabs.push(tab);
          replies.push({ addSheet: { properties: { sheetId: tab.sheetId, title: tab.title } } });
        } else if (request.deleteDimension?.range) {
          const { sheetId, startIndex, endIndex } = request.deleteDimension.range;
          call.sheetIds.push(sheetId);
          const tab = state.tabs.find((t) => t.sheetId === sheetId);
          if (!tab) return json(400, { error: { status: "INVALID_ARGUMENT" } });
          tab.rows.splice(startIndex, endIndex - startIndex);
          replies.push({});
        } else return json(400, { error: { status: "INVALID_ARGUMENT" } });
      }
      return json(200, { replies });
    }
    const values = /^(.*)\/values\/(.+?)(:append)?$/.exec(path);
    if (values && values[1] === rootPath && values[2]) {
      const title = tabOfRange(values[2]);
      call.tabTitle = title;
      const tab = state.tabs.find((t) => t.title === title);
      if (!tab) return json(400, { error: { status: "INVALID_ARGUMENT" } });
      if (values[3] && method === "POST") {
        if (url.searchParams.get("valueInputOption") !== "RAW") return json(400, { error: { status: "INVALID_ARGUMENT" } });
        tab.rows.push(...(body as { values: unknown[][] }).values.map((row) => [...row]));
        return json(200, {});
      }
      if (method === "GET") {
        let end = tab.rows.length;
        while (end > 0 && (tab.rows[end - 1]?.[0] ?? "") === "") end -= 1;
        return json(200, { values: tab.rows.slice(0, end).map((row) => (row[0] === undefined || row[0] === "" ? [] : [row[0]])) });
      }
    }
    return json(404, { error: { status: "NOT_FOUND" } });
  };

  return {
    state,
    root,
    handles: (url: URL) => url.toString().startsWith(root),
    handle,
    tab: (title: string) => state.tabs.find((t) => t.title === title),
  };
}
