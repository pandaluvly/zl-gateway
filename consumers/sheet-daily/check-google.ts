// Chạy tay để kiểm quyền Google: lấy token qua WIF rồi đọc metadata Sheet (chỉ đọc, không ghi).
//   node dist-consumers/consumers/sheet-daily/check-google.js
// Cần env GOOGLE_WIF_PRIVATE_KEY, GOOGLE_WIF_AUDIENCE, GOOGLE_WIF_ISSUER, GOOGLE_WIF_KID, GOOGLE_SA_EMAIL, SHEET_DAILY_ID (và GOOGLE_WIF_SUBJECT_SHEET nếu provider
// không nhận subject mặc định `sheet-daily`). Không in token.
import { getSheetsAccessToken, wifIdentity, wifSubject } from "../lib/google.js";

async function check(): Promise<number> {
  const { GOOGLE_WIF_PRIVATE_KEY: privateKey, GOOGLE_WIF_AUDIENCE: audience, GOOGLE_SA_EMAIL: serviceAccountEmail, SHEET_DAILY_ID: sheetId } = process.env;
  const missing = Object.entries({ GOOGLE_WIF_PRIVATE_KEY: privateKey, GOOGLE_WIF_AUDIENCE: audience, GOOGLE_SA_EMAIL: serviceAccountEmail, SHEET_DAILY_ID: sheetId })
    .filter(([, value]) => !value)
    .map(([key]) => key);
  if (missing.length > 0 || !privateKey || !audience || !serviceAccountEmail || !sheetId) {
    console.error(`Thiếu env: ${missing.join(", ")}`);
    return 1;
  }
  try {
    const token = await getSheetsAccessToken({ privateKey, audience, serviceAccountEmail, subject: wifSubject(process.env, "sheet"), identity: wifIdentity(process.env) });
    console.log("Lấy access token: OK");
    const fields = encodeURIComponent("properties.title,sheets.properties.title");
    const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=${fields}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      console.error(`Đọc metadata Sheet lỗi: HTTP ${response.status}`);
      return 1;
    }
    const body = (await response.json()) as { properties?: { title?: string }; sheets?: Array<{ properties?: { title?: string } }> };
    console.log(`Sheet: ${body.properties?.title ?? "(không rõ)"}`);
    for (const sheet of body.sheets ?? []) console.log(`- tab: ${sheet.properties?.title ?? "(không rõ)"}`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : "Lỗi không rõ");
    return 1;
  }
}

process.exitCode = await check();
