// Access token Google (Sheets, Calendar) qua Workload Identity Federation (JWKS nạp thẳng vào provider), chỉ node:crypto + fetch.
// Không log và không đưa token, JWT, khoá vào thông báo lỗi.
import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import type { FetchFn } from "./gateway.js";

export const WIF_JWT_AUDIENCE = "zalo-gateway-jobs";
export const STS_URL = "https://sts.googleapis.com/v1/token";
/** Subject mặc định của job sheet-daily; đổi bằng GOOGLE_WIF_SUBJECT_SHEET cho khớp attributeCondition của provider WIF. */
export const WIF_SUBJECT_SHEET = "sheet-daily";
/** Subject mặc định của bot Telegram (Calendar); đổi bằng GOOGLE_WIF_SUBJECT_BOT. */
export const WIF_SUBJECT_BOT = "telegram-bot";
const SUBJECT = /^[A-Za-z0-9._-]{1,64}$/;
const KID = /^[A-Za-z0-9._-]{1,64}$/;

function isHttpsUrl(value: string): boolean {
  if (value.length > 200) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** Định danh của khoá ký JWT: phải khớp issuer và kid đã khai ở provider WIF (JWKS). */
export type WifIdentity = Readonly<{ issuer: string; kid: string }>;

/** Đọc GOOGLE_WIF_ISSUER (URL https) và GOOGLE_WIF_KID. Thiếu hay sai dạng ⇒ GoogleAuthError chỉ ghi tên biến. */
export function wifIdentity(env: Record<string, string | undefined>): WifIdentity {
  const issuer = (env.GOOGLE_WIF_ISSUER ?? "").trim();
  const kid = (env.GOOGLE_WIF_KID ?? "").trim();
  if (!isHttpsUrl(issuer)) throw new GoogleAuthError("GOOGLE_WIF_ISSUER must be an https URL");
  if (!KID.test(kid)) throw new GoogleAuthError(`GOOGLE_WIF_KID must match ${KID.source}`);
  return { issuer, kid };
}

/** Subject WIF của một job: biến môi trường nếu có, không thì mặc định. Sai dạng ⇒ GoogleAuthError (không ghi giá trị). */
export function wifSubject(env: Record<string, string | undefined>, kind: "sheet" | "bot"): string {
  const key = kind === "sheet" ? "GOOGLE_WIF_SUBJECT_SHEET" : "GOOGLE_WIF_SUBJECT_BOT";
  const raw = (env[key] ?? "").trim();
  if (raw === "") return kind === "sheet" ? WIF_SUBJECT_SHEET : WIF_SUBJECT_BOT;
  if (!SUBJECT.test(raw)) throw new GoogleAuthError(`${key} must match ${SUBJECT.source}`);
  return raw;
}
export const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const JWT_LIFETIME_S = 600;

export class GoogleAuthError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

const base64url = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

/** Env giữ base64 của PEM; nhận luôn PEM trần cho tiện chạy tay. */
export function loadPrivateKey(value: string): KeyObject {
  const trimmed = value.trim();
  const pem = trimmed.startsWith("-----BEGIN") ? trimmed : Buffer.from(trimmed, "base64").toString("utf8");
  try {
    return createPrivateKey(pem);
  } catch {
    throw new GoogleAuthError("GOOGLE_WIF_PRIVATE_KEY is not a valid PEM private key");
  }
}

export function signWifJwt(key: KeyObject, nowMs: number, subject: string, identity: WifIdentity): string {
  const iat = Math.floor(nowMs / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: identity.kid };
  const claims = { iss: identity.issuer, sub: subject, aud: WIF_JWT_AUDIENCE, iat, exp: iat + JWT_LIFETIME_S };
  const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = sign("RSA-SHA256", Buffer.from(input), key);
  return `${input}.${base64url(signature)}`;
}

/** Chỉ lấy mã lỗi ngắn từ body (vd `invalid_grant`, `PERMISSION_DENIED`), bỏ phần mô tả dài. */
async function errorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    const error = body.error;
    const code = typeof error === "string" ? error
      : error && typeof error === "object" && typeof (error as { status?: unknown }).status === "string" ? (error as { status: string }).status
        : "";
    return /^[A-Za-z_]{1,64}$/.test(code) ? ` ${code}` : "";
  } catch {
    return "";
  }
}

async function postJson(doFetch: FetchFn, url: string, body: unknown, step: string, timeoutMs: number, bearer?: string): Promise<unknown> {
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new GoogleAuthError(`${step} failed: network error or timeout`);
  }
  if (!response.ok) throw new GoogleAuthError(`${step} failed: HTTP ${response.status}${await errorCode(response)}`, response.status);
  try {
    return await response.json();
  } catch {
    throw new GoogleAuthError(`${step} returned invalid JSON`);
  }
}

export type AccessTokenOptions = Readonly<{
  privateKey: string;
  /** `//iam.googleapis.com/projects/<số>/locations/global/workloadIdentityPools/<pool>/providers/<provider>` */
  audience: string;
  serviceAccountEmail: string;
  /** Claim `sub` của JWT tự ký (xem wifSubject). SA chỉ cho đúng subject của job đó mạo danh. */
  subject: string;
  /** Issuer và kid của JWT (xem wifIdentity). */
  identity: WifIdentity;
  scopes: readonly string[];
  fetch?: FetchFn;
  now?: () => number;
  timeoutMs?: number;
}>;

/** JWT tự ký (sub = subject) ⇒ STS ⇒ generateAccessToken cho service account với `scopes`. Token sống 600 giây. */
export async function getAccessToken(options: AccessTokenOptions): Promise<string> {
  if (!/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(options.serviceAccountEmail)) {
    throw new GoogleAuthError("GOOGLE_SA_EMAIL is not a service account email");
  }
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const jwt = signWifJwt(loadPrivateKey(options.privateKey), (options.now ?? Date.now)(), options.subject, options.identity);

  const sts = await postJson(doFetch, STS_URL, {
    grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
    audience: options.audience,
    scope: CLOUD_PLATFORM_SCOPE,
    requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
    subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
    subjectToken: jwt,
  }, "STS token exchange", timeoutMs) as { access_token?: unknown };
  if (typeof sts.access_token !== "string" || !sts.access_token) throw new GoogleAuthError("STS token exchange returned no access_token");

  const url = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${options.serviceAccountEmail}:generateAccessToken`;
  const iam = await postJson(doFetch, url, { scope: [...options.scopes], lifetime: "600s" }, "generateAccessToken", timeoutMs, sts.access_token) as { accessToken?: unknown };
  if (typeof iam.accessToken !== "string" || !iam.accessToken) throw new GoogleAuthError("generateAccessToken returned no accessToken");
  return iam.accessToken;
}

export type SheetsTokenOptions = Omit<AccessTokenOptions, "scopes">;

/** Token Sheets cho job sheet-daily: scope Sheets, subject do người gọi đưa (wifSubject). */
export function getSheetsAccessToken(options: SheetsTokenOptions): Promise<string> {
  return getAccessToken({ ...options, scopes: [SHEETS_SCOPE] });
}
