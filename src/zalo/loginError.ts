/** Không đọc được phiên đã lưu. Không kèm lỗi gốc: JSON.parse chép cả đoạn cookie vào message. */
export class SessionUnavailableError extends Error {
  constructor() {
    super("Zalo session is unavailable");
    this.name = "SessionUnavailableError";
  }
}

/** Không đọc được kho phiên (DB lỗi). Khác với mất phiên: được thử lại. */
export class SessionStoreError extends Error {
  constructor(readonly code?: string) {
    super("Zalo session store is unavailable");
    this.name = "SessionStoreError";
  }
}

/**
 * Phiên hỏng / Zalo từ chối đăng nhập: không được thử lại, phải quét QR.
 * Lỗi mạng và máy chủ (HTTP lỗi) thì trả false.
 */
export function isLoginRejected(error: unknown): boolean {
  if (error instanceof SessionUnavailableError) return true;
  // zca-js 2.4.0 đặt name = "ZcaApiError".
  if (!(error instanceof Error) || error.name !== "ZcaApiError") return false;
  return !/^Failed to fetch (login|server) info:/.test(error.message);
}
