export const errorCode = (error: unknown): string | undefined => {
  if (error !== null && typeof error === "object" && "code" in error && error.code != null) return String(error.code);
  return undefined;
};

// Chỉ lỗi kết nối mới đáng đệm lại để thử; mọi lỗi khác (23xxx, 22xxx, …) thử lại vẫn hỏng.
const CONNECTION_CODES = new Set([
  "57P01", "57P02", "57P03",
  "53300", // too_many_connections: server hết kết nối
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND",
]);

export const isConnectionError = (error: unknown): boolean => {
  const code = errorCode(error);
  if (code) return code.startsWith("08") || CONNECTION_CODES.has(code);
  // pg / pg-pool không gắn code cho các lỗi này.
  const message = error instanceof Error ? error.message : String(error);
  return /connection terminated|timeout exceeded when trying to connect|connection timeout|query read timeout|not queryable|cannot use a pool after calling end/i.test(message);
};

/** Lỗi kết nối DB, hoặc gọi Zalo bị timeout / rớt mạng. */
export const isNetworkError = (error: unknown): boolean => {
  if (isConnectionError(error)) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  // "fetch failed" là TypeError của fetch khi không tới được máy chủ.
  return error.message === "Zalo command timed out" || error.message === "fetch failed";
};

/** Giãn dần 5s, 10s, 20s, … tối đa 5 phút. `attempt` đếm từ 0. */
export const backoffMs = (attempt: number): number => Math.min(300_000, 5000 * 2 ** Math.min(attempt, 6));
