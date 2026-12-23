import { describe, expect, it, vi } from "vitest";
import { jpeg, pdf } from "../test/fileFixtures.js";
import { contentDisposition, DownloadAbortedError, isAllowedUrl, openDownload, readAll, resolveFile, responseType, withFile, type DownloadResult, type FetchFn } from "./messageFile.js";

const MB = 1024 * 1024;
/** Mở rồi đọc hết; lỗi giữa chừng trả về như lỗi trước khi mở, để so sánh gọn. */
async function downloadFile(url: string, options: Parameters<typeof openDownload>[1]): Promise<Exclude<DownloadResult, { ok: true }> | { ok: true; bytes: Buffer; contentType: string | null }> {
  const result = await openDownload(url, options);
  if (!result.ok) return result;
  try {
    return { ok: true, bytes: await readAll(result), contentType: result.contentType };
  } catch (error) {
    if (error instanceof DownloadAbortedError) return { ok: false, reason: error.reason };
    throw error;
  }
}

const CDN = "https://f21-zpc.zdn.vn/jpg/123/anh.jpg";

/** fetch giả: trả lần lượt các phản hồi, ghi lại URL đã gọi. Không gọi mạng thật. */
function fakeFetch(...responses: (Response | (() => Promise<Response>))[]) {
  const urls: string[] = [];
  const fetchFn = vi.fn(async (input: Parameters<FetchFn>[0]) => {
    urls.push(String(input));
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return typeof next === "function" ? next() : next;
  });
  return { fetch: fetchFn as unknown as FetchFn, urls };
}

const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

describe("isAllowedUrl (chép từ consumers/lib/zaloMedia.ts, thêm mdchat.me)", () => {
  it.each([
    [CDN, true], ["https://zdn.vn/a", true], ["https://a.b.dlfl.vn/x", true], ["https://x.zadn.vn/x", true], ["http://f.zdn.vn/a", true],
    ["https://video-stal-28-te-vnso-pt-48.mdchat.me/v", true], ["https://mdchat.me.evil.com/v", false],
    ["https://zdn.vn.evil.com/a", false], ["https://evilzdn.vn/a", false], ["https://1.2.3.4/a", false], ["https://[::1]/a", false],
    ["https://f.zdn.vn:8443/a", false], ["https://user:pass@f.zdn.vn/a", false], ["ftp://f.zdn.vn/a", false], ["không phải url", false],
  ])("%s ⇒ %s", (url, allowed) => {
    expect(isAllowedUrl(url)).toBe(allowed);
  });
});

describe("resolveFile", () => {
  const photo = (params: object | string, href = CDN) => ({ msg_id: "m1", type: "chat.photo", recalled_at: null, attachment: { href, params: typeof params === "string" ? params : JSON.stringify(params) } });

  it("uses the hd photo only when its size is known and within 25 MB", () => {
    const MAX_DOWNLOAD_BYTES = 25 * MB;
    expect(resolveFile(photo({ hd: "https://f.zdn.vn/hd.jpg", fileSize: 1000 }))).toMatchObject({ kind: "image", url: "https://f.zdn.vn/hd.jpg", size: 1000, name: "m1.jpg", ext: "jpg" });
    expect(resolveFile(photo({ hd: "https://f.zdn.vn/hd.jpg" }))?.url).toBe(CDN);
    expect(resolveFile(photo({ hd: "https://f.zdn.vn/hd.jpg", fileSize: MAX_DOWNLOAD_BYTES + 1 }))?.url).toBe(CDN);
    expect(resolveFile(photo("hỏng"))?.url).toBe(CDN);
    expect(resolveFile({ ...photo({}), attachment: { params: JSON.stringify({ hd: "https://f.zdn.vn/hd.png" }) } })).toMatchObject({ url: "https://f.zdn.vn/hd.png", ext: "png", name: "m1.png" });
  });

  it("names a file from its title and extension", () => {
    const file = { msg_id: "m2", type: "share.file", recalled_at: null, attachment: { href: "https://dl.dlfl.vn/x", title: " Báo giá.pdf ", params: { fileExt: "pdf", fileSize: "2048" } } };
    expect(resolveFile(file)).toMatchObject({ kind: "file", name: "Báo giá.pdf", ext: "pdf", size: 2048, url: "https://dl.dlfl.vn/x" });
    expect(resolveFile({ ...file, attachment: { href: "https://dl.dlfl.vn/x", params: "{\"fileExt\":\"docx\"}" } })).toMatchObject({ name: "m2.docx", ext: "docx", size: null });
  });

  it("resolves videos, voice messages and gifs", () => {
    const video = { msg_id: "v1", type: "chat.video.msg", recalled_at: null, attachment: { href: "https://video-stal-1.dlmd.me/x", params: JSON.stringify({ duration: 12_400, fileSize: 5000 }) } };
    expect(resolveFile(video)).toMatchObject({ kind: "video", name: "v1.mp4", ext: "mp4", size: 5000, duration: 12, url: "https://video-stal-1.dlmd.me/x" });
    const voice = { msg_id: "a1", type: "chat.voice", recalled_at: null, attachment: { href: "https://voice-aac-dl.zdn.vn/a.aac", params: { m4a: "https://voice-aac-dl.zdn.vn/a.m4a", duration: 2461 } } };
    expect(resolveFile(voice)).toMatchObject({ kind: "voice", name: "a1.m4a", ext: "m4a", duration: 2, url: "https://voice-aac-dl.zdn.vn/a.m4a" });
    expect(resolveFile({ ...voice, attachment: { href: "https://voice-aac-dl.zdn.vn/a.aac", params: {} } })).toMatchObject({ name: "a1.aac", ext: "aac", duration: null });
    const gif = { msg_id: "g1", type: "chat.gif", recalled_at: null, attachment: { href: "https://zgif-v2.zdn.vn/s.gif", params: { hd: "https://zgif-v2.zdn.vn/hd.gif" } } };
    expect(resolveFile(gif)).toMatchObject({ kind: "gif", name: "g1.gif", url: "https://zgif-v2.zdn.vn/hd.gif" });
    expect(resolveFile({ ...video, attachment: { params: "{}" } })).toBeNull();
  });

  it("has no file for other types, recalled messages, or messages without a link", () => {
    expect(resolveFile({ msg_id: "m", type: "webchat", recalled_at: null, attachment: { href: CDN } })).toBeNull();
    expect(resolveFile({ ...photo({}), recalled_at: "2026-12-18T00:00:00Z" })).toBeNull();
    expect(resolveFile({ msg_id: "m", type: "share.file", recalled_at: null, attachment: { title: "a.pdf" } })).toBeNull();
    expect(resolveFile({ msg_id: "m", type: "chat.photo", recalled_at: null, attachment: null })).toBeNull();
  });

  it("adds a `file` field without the link", () => {
    const row = withFile(photo({}));
    expect(row.file).toEqual({ kind: "image", name: "m1.jpg", size: null, ext: "jpg", duration: null });
    expect(JSON.stringify(row.file)).not.toContain("zdn.vn");
    expect(withFile({ msg_id: "m", type: "webchat", recalled_at: null, attachment: null }).file).toBeNull();
  });
});

describe("downloadFile (fetch giả)", () => {
  it("downloads a file with a 200", async () => {
    const { fetch, urls } = fakeFetch(new Response(new Uint8Array(pdf()), { headers: { "content-type": "application/pdf" } }));
    const result = await downloadFile(CDN, { fetch });
    expect(result).toMatchObject({ ok: true, contentType: "application/pdf" });
    expect(result.ok && result.bytes.equals(pdf())).toBe(true);
    expect(urls).toEqual([CDN]);
  });

  it("follows a redirect to another Zalo host, checking the host every time", async () => {
    const { fetch, urls } = fakeFetch(redirect("https://b.dlfl.vn/x"), new Response("ok"));
    expect(await downloadFile(CDN, { fetch })).toMatchObject({ ok: true });
    expect(urls).toEqual([CDN, "https://b.dlfl.vn/x"]);
  });

  it("refuses a link that is not on a Zalo host or not https, without calling it", async () => {
    for (const url of ["https://evil.example/a.jpg", "http://f.zdn.vn/a.jpg", "https://10.0.0.5/a"]) {
      const { fetch, urls } = fakeFetch();
      expect(await downloadFile(url, { fetch })).toEqual({ ok: false, reason: "host" });
      expect(urls).toEqual([]);
    }
  });

  it("refuses to follow a redirect to a foreign host or to http", async () => {
    for (const location of ["https://evil.example/steal", "http://f.zdn.vn/a", "https://169.254.169.254/latest"]) {
      const { fetch, urls } = fakeFetch(redirect(location));
      expect(await downloadFile(CDN, { fetch })).toEqual({ ok: false, reason: "redirect" });
      expect(urls).toEqual([CDN]);
    }
  });

  it("stops after five redirects", async () => {
    const { fetch, urls } = fakeFetch(...Array.from({ length: 6 }, (_, index) => redirect(`https://f.zdn.vn/${index}`)));
    expect(await downloadFile(CDN, { fetch })).toEqual({ ok: false, reason: "redirect" });
    expect(urls).toHaveLength(6);
  });

  it("answers too_large from content-length, and while streaming past the cap", async () => {
    const declared = fakeFetch(new Response("x", { headers: { "content-length": String(25 * MB + 1) } }));
    expect(await downloadFile(CDN, { fetch: declared.fetch, maxBytes: 25 * MB })).toEqual({ ok: false, reason: "too_large" });

    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
    });
    const streamed = fakeFetch(new Response(endless));
    expect(await downloadFile(CDN, { fetch: streamed.fetch, maxBytes: 25 * MB })).toEqual({ ok: false, reason: "too_large" });
    // Ngắt ngay khi vượt 25 MB, không đọc hết.
    expect(pulled).toBeLessThanOrEqual(27);
  });

  it("maps a CDN error to http, and a network error to network", async () => {
    expect(await downloadFile(CDN, { fetch: fakeFetch(new Response("gone", { status: 403 })).fetch })).toEqual({ ok: false, reason: "http" });
    expect(await downloadFile(CDN, { fetch: fakeFetch(async () => { throw new TypeError("fetch failed"); }).fetch })).toEqual({ ok: false, reason: "network" });
  });

  it("times out", async () => {
    const hanging: FetchFn = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
    expect(await downloadFile(CDN, { fetch: hanging, idleMs: 20 })).toEqual({ ok: false, reason: "timeout" });
  });

  it("times out when the body stalls, but not while bytes keep coming", async () => {
    let sentOne = false;
    const stalls = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sentOne) { sentOne = true; controller.enqueue(new Uint8Array(100)); return; }
        return new Promise(() => undefined); // đứng im mãi
      },
    });
    const stalled = fakeFetch(() => Promise.resolve(new Response(stalls)));
    const hangingFetch: FetchFn = async (input, init) => {
      const response = await stalled.fetch(input, init);
      return response;
    };
    expect(await downloadFile(CDN, { fetch: hangingFetch, idleMs: 30 })).toEqual({ ok: false, reason: "timeout" });

    // 10 mảnh, mỗi mảnh cách 40 ms: tổng 400 ms > idleMs 300 nhưng chưa lần nào đứng quá 300 ms (biên rộng để máy bận không làm hụt).
    let count = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (count++ >= 10) controller.close(); else controller.enqueue(new Uint8Array(10));
      },
    });
    const result = await downloadFile(CDN, { fetch: fakeFetch(new Response(slow)).fetch, idleMs: 300 });
    expect(result.ok ? result.bytes.length : -1).toBe(100);
  });

  it("streams without holding the whole file: bytes are pulled only as the reader asks", async () => {
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 200) controller.close(); else controller.enqueue(new Uint8Array(MB));
      },
    }, { highWaterMark: 0 });
    const opened = await openDownload(CDN, { fetch: fakeFetch(new Response(big)).fetch });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    // Mới mở: chỉ đọc đủ phần đầu để nhận diện loại.
    expect(pulled).toBeLessThanOrEqual(3);
    let total = 0;
    for await (const chunk of opened.body) total += (chunk as Buffer).length;
    expect(total).toBe(200 * MB);
  });

  it("does not pass on content-length of a compressed response", async () => {
    const plain = await openDownload(CDN, { fetch: fakeFetch(new Response("abc", { headers: { "content-length": "3" } })).fetch });
    expect(plain.ok && plain.contentLength).toBe(3);
    const gzip = await openDownload(CDN, { fetch: fakeFetch(new Response("abc", { headers: { "content-length": "2", "content-encoding": "gzip" } })).fetch });
    expect(gzip.ok && gzip.contentLength).toBeNull();
  });
});

describe("response headers", () => {
  it("keeps a specific CDN content-type and sniffs a generic one", () => {
    expect(responseType("image/jpeg", Buffer.alloc(0))).toBe("image/jpeg");
    expect(responseType("application/octet-stream", jpeg(1, 1))).toBe("image/jpeg");
    expect(responseType(null, pdf())).toBe("application/pdf");
    expect(responseType("", Buffer.from("x"))).toBe("application/octet-stream");
    expect(responseType("bậy bạ", Buffer.from("x"))).toBe("application/octet-stream");
  });

  it("encodes the file name as RFC 8187 and strips path and control characters", () => {
    expect(contentDisposition("Báo giá (1).pdf")).toBe("attachment; filename=\"Bao gia (1).pdf\"; filename*=UTF-8''B%C3%A1o%20gi%C3%A1%20%281%29.pdf");
    expect(contentDisposition("Đơn \"x\"\u202Efdp.exe")).toBe("attachment; filename=\"Don _x__fdp.exe\"; filename*=UTF-8''%C4%90%C6%A1n%20%22x%22_fdp.exe");
    expect(contentDisposition("../a\r\nb.pdf")).toBe("attachment; filename=\".._a__b.pdf\"; filename*=UTF-8''.._a__b.pdf");
    // Tên dài cắt đúng chỗ emoji, hay có surrogate lẻ: không ném lỗi.
    expect(() => contentDisposition(`${"a".repeat(254)}😀😀.pdf`)).not.toThrow();
    expect(() => contentDisposition("a\uD800b.pdf")).not.toThrow();
    expect(contentDisposition("it's.txt")).toBe("attachment; filename=\"it_s.txt\"; filename*=UTF-8''it%27s.txt");
  });
});
