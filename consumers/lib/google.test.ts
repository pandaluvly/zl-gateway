import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CALENDAR_SCOPE, getAccessToken, getSheetsAccessToken, GoogleAuthError, loadPrivateKey, signWifJwt, STS_URL, WIF_SUBJECT_BOT, WIF_SUBJECT_SHEET, wifIdentity, wifSubject } from "./google.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pemBase64 = Buffer.from(pem).toString("base64");
const AUDIENCE = "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider";
const SA = "sheet-writer@my-project.iam.gserviceaccount.com";
const NOW = Date.parse("2026-12-10T00:30:00Z");
const ISSUER = "https://gateway.example.com/wif";
const IDENTITY = { issuer: ISSUER, kid: "test-kid" };

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe("signWifJwt", () => {
  it("signs RS256 with the agreed kid and claims, verifiable with the public key", () => {
    const jwt = signWifJwt(loadPrivateKey(pemBase64), NOW, "sheet-daily", IDENTITY);
    const [h, c, s] = jwt.split(".");
    expect(decode(h!)).toEqual({ alg: "RS256", typ: "JWT", kid: "test-kid" });
    const iat = Math.floor(NOW / 1000);
    expect(decode(c!)).toEqual({ iss: ISSUER, sub: "sheet-daily", aud: "zalo-gateway-jobs", iat, exp: iat + 600 });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s!, "base64url"))).toBe(true);
  });

  it("accepts a raw PEM and rejects garbage without echoing it", () => {
    expect(() => loadPrivateKey(pem)).not.toThrow();
    expect(() => loadPrivateKey("bm90IGEga2V5")).toThrow(/not a valid PEM/);
  });
});

describe("getSheetsAccessToken", () => {
  it("exchanges the JWT at STS then calls generateAccessToken for the service account", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      if (String(input) === STS_URL) return json(200, { access_token: "sts-federated-token", token_type: "Bearer", expires_in: 3600 });
      return json(200, { accessToken: "ya29.sheets-token", expireTime: "2026-12-10T00:40:00Z" });
    }) as typeof fetch;

    const token = await getSheetsAccessToken({ privateKey: pemBase64, audience: AUDIENCE, serviceAccountEmail: SA, subject: WIF_SUBJECT_SHEET, identity: IDENTITY, fetch: fetchMock, now: () => NOW });
    expect(token).toBe("ya29.sheets-token");
    expect(calls).toHaveLength(2);

    const sts = JSON.parse(String(calls[0]?.init.body)) as Record<string, string>;
    expect(calls[0]?.init.method).toBe("POST");
    expect(sts).toMatchObject({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      audience: AUDIENCE,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
    });
    const [, claims] = String(sts.subjectToken).split(".");
    expect(decode(claims!).sub).toBe("sheet-daily");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBeUndefined();

    expect(calls[1]?.url).toBe(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${SA}:generateAccessToken`);
    expect((calls[1]?.init.headers as Record<string, string>).authorization).toBe("Bearer sts-federated-token");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ scope: ["https://www.googleapis.com/auth/spreadsheets"], lifetime: "600s" });
  });

  it("throws a short error without the JWT when STS refuses", async () => {
    let jwt = "";
    const fetchMock = (async (_input: URL | RequestInfo, init?: RequestInit) => {
      jwt = (JSON.parse(String(init?.body)) as { subjectToken: string }).subjectToken;
      return json(400, { error: "invalid_grant", error_description: `bad token ${jwt}` });
    }) as typeof fetch;
    const error = await getSheetsAccessToken({ privateKey: pemBase64, audience: AUDIENCE, serviceAccountEmail: SA, subject: WIF_SUBJECT_SHEET, identity: IDENTITY, fetch: fetchMock }).then(() => new Error("expected a rejection"), (e: unknown) => e as Error);
    expect(error.message).toBe("STS token exchange failed: HTTP 400 invalid_grant");
    expect(jwt.split(".")).toHaveLength(3);
    expect(error.message).not.toContain(jwt.split(".")[2]);
    expect(error.message).not.toContain("bad token");
  });

  it("throws without leaking the federated token when generateAccessToken is denied", async () => {
    const fetchMock = (async (input: URL | RequestInfo) => String(input) === STS_URL
      ? json(200, { access_token: "sts-federated-token" })
      : json(403, { error: { code: 403, status: "PERMISSION_DENIED", message: "token sts-federated-token lacks iam.serviceAccounts.getAccessToken" } })) as typeof fetch;
    const error = await getSheetsAccessToken({ privateKey: pemBase64, audience: AUDIENCE, serviceAccountEmail: SA, subject: WIF_SUBJECT_SHEET, identity: IDENTITY, fetch: fetchMock }).then(() => new Error("expected a rejection"), (e: unknown) => e as Error);
    expect(error.message).toBe("generateAccessToken failed: HTTP 403 PERMISSION_DENIED");
    expect(error.message).not.toContain("sts-federated-token");
  });

  it("rejects a non service-account email before calling Google", async () => {
    let called = 0;
    const fetchMock = (async () => { called += 1; return json(200, { access_token: "x" }); }) as typeof fetch;
    await expect(getSheetsAccessToken({ privateKey: pemBase64, audience: AUDIENCE, serviceAccountEmail: "a@gmail.com", subject: WIF_SUBJECT_SHEET, identity: IDENTITY, fetch: fetchMock })).rejects.toThrow(/service account/);
    expect(called).toBe(0);
  });
});

describe("getAccessToken (subject and scopes)", () => {
  const CAL_SA = "calendar-writer@my-project.iam.gserviceaccount.com";
  const recorder = () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return String(input) === STS_URL ? json(200, { access_token: "sts-token" }) : json(200, { accessToken: "ya29.token" });
    }) as typeof fetch;
    return { calls, fetchMock };
  };

  it("signs the bot subject and asks for the Calendar scope for the Calendar service account", async () => {
    const { calls, fetchMock } = recorder();
    const token = await getAccessToken({
      privateKey: pemBase64, audience: AUDIENCE, serviceAccountEmail: CAL_SA, subject: WIF_SUBJECT_BOT, identity: IDENTITY, scopes: [CALENDAR_SCOPE], fetch: fetchMock, now: () => NOW,
    });
    expect(token).toBe("ya29.token");
    expect(WIF_SUBJECT_BOT).toBe("telegram-bot");
    expect(CALENDAR_SCOPE).toBe("https://www.googleapis.com/auth/calendar.events");
    const sts = JSON.parse(String(calls[0]?.init.body)) as { subjectToken: string };
    const [h, c, s] = sts.subjectToken.split(".");
    const iat = Math.floor(NOW / 1000);
    expect(decode(c!)).toEqual({ iss: ISSUER, sub: "telegram-bot", aud: "zalo-gateway-jobs", iat, exp: iat + 600 });
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s!, "base64url"))).toBe(true);
    expect(calls[1]?.url).toBe(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${CAL_SA}:generateAccessToken`);
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ scope: ["https://www.googleapis.com/auth/calendar.events"], lifetime: "600s" });
  });

  it("getSheetsAccessToken signs the subject it is given and asks for the Sheets scope", async () => {
    const { calls, fetchMock } = recorder();
    await getSheetsAccessToken({ privateKey: pemBase64, audience: AUDIENCE, serviceAccountEmail: SA, subject: WIF_SUBJECT_SHEET, identity: IDENTITY, fetch: fetchMock, now: () => NOW });
    const sts = JSON.parse(String(calls[0]?.init.body)) as { subjectToken: string };
    expect(decode(sts.subjectToken.split(".")[1]!).sub).toBe("sheet-daily");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ scope: ["https://www.googleapis.com/auth/spreadsheets"], lifetime: "600s" });
  });
});

describe("wifSubject", () => {
  it("defaults to sheet-daily and telegram-bot, and takes the env value when set", () => {
    expect(wifSubject({}, "sheet")).toBe("sheet-daily");
    expect(wifSubject({ GOOGLE_WIF_SUBJECT_SHEET: " " }, "sheet")).toBe("sheet-daily");
    expect(wifSubject({}, "bot")).toBe("telegram-bot");
    expect(wifSubject({ GOOGLE_WIF_SUBJECT_SHEET: "old-job-name" }, "sheet")).toBe("old-job-name");
    expect(wifSubject({ GOOGLE_WIF_SUBJECT_BOT: "my-bot" }, "bot")).toBe("my-bot");
    expect(wifSubject({ GOOGLE_WIF_SUBJECT_BOT: "my-bot" }, "sheet")).toBe("sheet-daily");
  });

  it("rejects a malformed subject without echoing it", () => {
    for (const bad of ["có dấu", "a/b", "x".repeat(65)]) {
      let caught: unknown;
      try {
        wifSubject({ GOOGLE_WIF_SUBJECT_SHEET: bad }, "sheet");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(GoogleAuthError);
      expect((caught as Error).message).toContain("GOOGLE_WIF_SUBJECT_SHEET");
      expect((caught as Error).message).not.toContain(bad);
    }
  });
});

describe("wifIdentity", () => {
  it("reads issuer and kid from env, trimmed", () => {
    expect(wifIdentity({ GOOGLE_WIF_ISSUER: ` ${ISSUER} `, GOOGLE_WIF_KID: "test-kid" })).toEqual(IDENTITY);
  });

  it.each([
    [{ GOOGLE_WIF_KID: "test-kid" }, /GOOGLE_WIF_ISSUER/],
    [{ GOOGLE_WIF_ISSUER: "http://gateway.example.com/wif", GOOGLE_WIF_KID: "test-kid" }, /GOOGLE_WIF_ISSUER/],
    [{ GOOGLE_WIF_ISSUER: "không phải url", GOOGLE_WIF_KID: "test-kid" }, /GOOGLE_WIF_ISSUER/],
    [{ GOOGLE_WIF_ISSUER: ISSUER }, /GOOGLE_WIF_KID/],
    [{ GOOGLE_WIF_ISSUER: ISSUER, GOOGLE_WIF_KID: "có dấu cách" }, /GOOGLE_WIF_KID/],
  ])("refuses %j without echoing the value", (env, message) => {
    let caught: unknown;
    try {
      wifIdentity(env);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GoogleAuthError);
    expect((caught as Error).message).toMatch(message);
    expect((caught as Error).message).not.toMatch(/example|không phải|dấu cách/);
  });
});
