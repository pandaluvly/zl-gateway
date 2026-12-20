/** Vị trí keyset: (mốc thời gian, id). `ts` giữ đủ micro giây của Postgres, Date của JS chỉ giữ mili giây. */
export type Cursor = Readonly<{ ts: string; id: string }>;

const TIMESTAMP = /^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

export const cursorTimestampSql = (column: string): string =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export const encodeCursor = ({ ts, id }: Cursor): string =>
  Buffer.from(JSON.stringify([ts, id])).toString("base64url");

const isRealTimestamp = (value: string): boolean => {
  if (!TIMESTAMP.test(value)) return false;
  const time = Date.parse(value);
  // So lại để loại ngày như 30/02 mà Date tự cộng dồn sang tháng sau.
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
};

export function decodeCursor(value: string, idPattern: RegExp): Cursor | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [ts, id] = parsed as unknown[];
  if (typeof ts !== "string" || typeof id !== "string" || !isRealTimestamp(ts) || !idPattern.test(id)) return null;
  return { ts, id };
}

/** `rows` được lấy dư một dòng (LIMIT limit+1) để biết còn trang sau hay không. */
export function toPage<Row extends { cursor_ts: string; cursor_id: string }>(rows: Row[], limit: number, previous: string | null = null) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const lastCursor = last ? encodeCursor({ ts: last.cursor_ts, id: last.cursor_id }) : previous;
  return {
    data: page.map((row) => {
      const item: Partial<Row> = { ...row };
      delete item.cursor_ts;
      delete item.cursor_id;
      return item;
    }),
    next_cursor: rows.length > limit ? lastCursor : null,
    last_cursor: lastCursor,
  };
}
