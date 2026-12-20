// Tải / kiểm link ảnh, file của Zalo cho các job (spec 2026-12-17 §2, §3). Cùng luật với `tools/zg/media.ts`:
// chỉ host Zalo (allowlist), chặn IP trần, cổng lạ, user:pass; tự theo chuyển hướng (redirect manual, tối đa 5 lần) và kiểm host
// MỖI lần; thử lại đúng một lần khi lỗi mạng tạm thời. Chỉ giữ trong bộ nhớ, không ghi đĩa.
// Ép IPv4 là việc của tiến trình: main của job gọi preferIpv4() (cuối file).
// Thông báo lỗi KHÔNG chứa link (link Zalo có chữ ký, coi như bí mật) hay nội dung tệp.

import { setDefaultResultOrder } from "node:dns";
import { setDefaultAutoSelectFamily } from "node:net";

export const ALLOWED_HOST_SUFFIXES = ["zdn.vn", "zadn.vn", "dlfl.vn", "flchat.vn", "dlmd.me"] as const;
export const MAX_REDIRECTS = 5;
export const DOWNLOAD_TIMEOUT_MS = 60_000;
export const PROBE_TIMEOUT_MS = 15_000;
export const RETRY_DELAY_MS = 1_000;
/** Loại tin có tệp mà job đọc hay kiểm link: ảnh và file. */
export const MEDIA_TYPES = ["chat.photo", "share.file"] as const;

export type FetchFn = typeof fetch;

/** Link được phép gọi: http(s), host thuộc allowlist (đúng tên hoặc tên con), không IP trần, không cổng, không user:pass. */
export function isAllowedUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return false; // IP trần (v4, v6)
  return ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** `attachment.href` của tin ảnh/file chưa thu hồi, chỉ khi link thuộc allowlist; còn lại null. */
export function mediaHref(message: Readonly<{ type: string | null; recalled_at: string | null; attachment?: unknown }>): string | null {
  if (message.recalled_at || !(MEDIA_TYPES as readonly string[]).includes(message.type ?? "")) return null;
  const href = asRecord(message.attachment)?.href;
  return typeof href === "string" && isAllowedUrl(href) ? href : null;
}

export type MediaErrorCode = "host" | "redirect" | "http" | "too_large" | "timeout" | "network";

export class MediaError extends Error {
  constructor(
    readonly code: MediaErrorCode,
    message: string,
    /** Lỗi mạng tạm thời: thử lại được. */
    readonly retryable = false,
    readonly status?: number,
  ) {
    super(message);
    this.name = "MediaError";
  }
}

const isAbort = (error: unknown): boolean => error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

/**
 * Gọi `url` và tự theo chuyển hướng, kiểm host trước MỖI lần gọi. Trả phản hồi cuối (không phải 3xx); người gọi tự đọc hoặc huỷ thân.
 */
async function openFollowing(url: string, fetchFn: FetchFn, headers: Record<string, string>, signal: AbortSignal, timeoutMs: number): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop += 1) {
    if (!isAllowedUrl(current)) throw new MediaError("host", "link không thuộc máy chủ Zalo, không gọi");
    let response: Response;
    try {
      response = await fetchFn(current, { method: "GET", headers, redirect: "manual", signal });
    } catch (error) {
      if (isAbort(error)) throw new MediaError("timeout", `quá ${timeoutMs / 1000} giây chưa xong`);
      throw new MediaError("network", "lỗi mạng", true);
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) throw new MediaError("redirect", `máy chủ trả ${response.status} không kèm địa chỉ mới`, false, response.status);
      if (hop >= MAX_REDIRECTS) throw new MediaError("redirect", "chuyển hướng quá nhiều lần", false, response.status);
      try {
        current = new URL(location, current).toString();
      } catch {
        throw new MediaError("redirect", "địa chỉ chuyển hướng hỏng", false, response.status);
      }
      continue;
    }
    return response;
  }
}

async function withRetry<T>(run: () => Promise<T>, retryDelayMs: number): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof MediaError) || !error.retryable) throw error;
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    return run();
  }
}

export type DownloadOptions = Readonly<{ fetch?: FetchFn; maxBytes: number; timeoutMs?: number; retryDelayMs?: number }>;
export type Downloaded = Readonly<{ bytes: Buffer; contentType: string | null }>;

/**
 * Tải cả tệp vào bộ nhớ (≤ `maxBytes`, vượt ⇒ MediaError "too_large", không đọc tiếp). Chỉ nhận HTTP 200.
 * Thử lại một lần khi lỗi mạng (không thử lại lỗi HTTP, quá cỡ, host lạ, hết giờ).
 */
export async function download(url: string, options: DownloadOptions): Promise<Downloaded> {
  const fetchFn = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  return withRetry(async () => {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await openFollowing(url, fetchFn, {}, signal, timeoutMs);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new MediaError("http", `máy chủ trả HTTP ${response.status}`, false, response.status);
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new MediaError("too_large", "tệp lớn hơn giới hạn, không tải");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > options.maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new MediaError("too_large", "tệp lớn hơn giới hạn, không tải");
          }
          chunks.push(value);
        }
      } catch (error) {
        if (error instanceof MediaError) throw error;
        if (signal.aborted) throw new MediaError("timeout", `quá ${timeoutMs / 1000} giây chưa xong`);
        throw new MediaError("network", "lỗi mạng", true);
      }
    }
    return { bytes: Buffer.concat(chunks), contentType: response.headers.get("content-type") };
  }, options.retryDelayMs ?? RETRY_DELAY_MS);
}

export type ProbeOptions = Readonly<{ fetch?: FetchFn; timeoutMs?: number; retryDelayMs?: number }>;
export type ProbeResult = Readonly<{ alive: boolean; status: number | null; code?: MediaErrorCode }>;

/**
 * Kiểm link còn sống: GET với `Range: bytes=0-0`, theo chuyển hướng như download, "còn" khi ra 200 hoặc 206.
 * Không đọc thân (huỷ ngay). Không ném lỗi: lỗi nào cũng thành `alive: false` kèm mã ngắn.
 */
export async function probe(url: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  const fetchFn = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  try {
    return await withRetry(async () => {
      const signal = AbortSignal.timeout(timeoutMs);
      const response = await openFollowing(url, fetchFn, { range: "bytes=0-0" }, signal, timeoutMs);
      await response.body?.cancel().catch(() => undefined);
      const alive = response.status === 200 || response.status === 206;
      return alive ? { alive, status: response.status } : { alive, status: response.status, code: "http" as const };
    }, options.retryDelayMs ?? RETRY_DELAY_MS);
  } catch (error) {
    if (error instanceof MediaError) return { alive: false, status: error.status ?? null, code: error.code };
    return { alive: false, status: null, code: "network" };
  }
}

/** Container không có IPv6: ép IPv4 cho mọi kết nối của tiến trình (gọi ở main của job, không gọi lúc import). */
export function preferIpv4(): void {
  setDefaultResultOrder("ipv4first");
  setDefaultAutoSelectFamily(false);
}
