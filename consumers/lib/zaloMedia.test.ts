import { describe, expect, it } from "vitest";
import { download, isAllowedUrl, MAX_REDIRECTS, MediaError, mediaHref, probe } from "./zaloMedia.js";

type Call = { url: string; headers: Record<string, string>; redirect?: RequestRedirect };

/** fetch giả theo bảng URL ⇒ hàm trả Response (hoặc ném). Ghi lại mọi lần gọi. */
function fakeFetch(routes: Record<string, (call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fn = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const call: Call = { url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, ...(init?.redirect ? { redirect: init.redirect } : {}) };
    calls.push(call);
    const route = routes[call.url];
    if (!route) throw new Error(`unexpected ${call.url}`);
    return route(call);
  }) as typeof fetch;
  return { fn, calls };
}

const redirect = (to: string, status = 302) => () => new Response(null, { status, headers: { location: to } });
const networkError = () => { throw new TypeError("fetch failed"); };

describe("isAllowedUrl", () => {
  it.each([
    ["https://photo-stal-1.zdn.vn/a.jpg", true],
    ["https://zdn.vn/a.jpg", true],
    ["http://f1.dlfl.vn/x.pdf", true],
    ["https://a.flchat.vn/x", true],
    ["https://cdn.zadn.vn/x", true],
    ["https://s.dlmd.me/x", true],
    ["https://zdn.vn./a.jpg", true],
    ["https://evilzdn.vn/a.jpg", false],
    ["https://zdn.vn.evil.com/a.jpg", false],
    ["https://1.2.3.4/a.jpg", false],
    ["https://[::1]/a.jpg", false],
    ["https://zdn.vn:8443/a.jpg", false],
    ["https://user:pass@zdn.vn/a.jpg", false],
    ["ftp://zdn.vn/a.jpg", false],
    ["file:///etc/passwd", false],
    ["không phải link", false],
  ])("%s ⇒ %s", (url, ok) => {
    expect(isAllowedUrl(url)).toBe(ok);
  });
});

describe("mediaHref", () => {
  const base = { type: "chat.photo", recalled_at: null, attachment: { href: "https://photo.zdn.vn/a.jpg" } };
  it("ảnh và file có href hợp lệ ⇒ href; loại khác, thu hồi, host lạ, thiếu href ⇒ null", () => {
    expect(mediaHref(base)).toBe("https://photo.zdn.vn/a.jpg");
    expect(mediaHref({ ...base, type: "share.file" })).toBe("https://photo.zdn.vn/a.jpg");
    expect(mediaHref({ ...base, type: "chat.video.msg" })).toBeNull();
    expect(mediaHref({ ...base, type: "webchat" })).toBeNull();
    expect(mediaHref({ ...base, recalled_at: "2026-12-01T00:00:00Z" })).toBeNull();
    expect(mediaHref({ ...base, attachment: { href: "https://evil.com/a.jpg" } })).toBeNull();
    expect(mediaHref({ ...base, attachment: { href: 5 } })).toBeNull();
    expect(mediaHref({ ...base, attachment: null })).toBeNull();
    expect(mediaHref({ ...base, attachment: undefined })).toBeNull();
  });
});

describe("probe", () => {
  const URL0 = "https://f1.dlfl.vn/file.pdf";

  it("GET với Range bytes=0-0, redirect manual; 206 hoặc 200 ⇒ còn", async () => {
    const f = fakeFetch({ [URL0]: () => new Response("x", { status: 206 }) });
    expect(await probe(URL0, { fetch: f.fn })).toEqual({ alive: true, status: 206 });
    expect(f.calls[0]?.headers.range).toBe("bytes=0-0");
    expect(f.calls[0]?.redirect).toBe("manual");
    const ok = fakeFetch({ [URL0]: () => new Response("toàn bộ tệp", { status: 200 }) });
    expect((await probe(URL0, { fetch: ok.fn })).alive).toBe(true);
  });

  it("404/410/403 ⇒ chết, có mã http và status", async () => {
    for (const status of [404, 410, 403]) {
      const f = fakeFetch({ [URL0]: () => new Response(null, { status }) });
      expect(await probe(URL0, { fetch: f.fn })).toEqual({ alive: false, status, code: "http" });
    }
  });

  it("theo chuyển hướng trong allowlist, kiểm host mỗi lần; chuyển ra host lạ ⇒ không gọi host đó", async () => {
    const hop = "https://s.dlmd.me/next";
    const f = fakeFetch({ [URL0]: redirect(hop), [hop]: () => new Response(null, { status: 206 }) });
    expect((await probe(URL0, { fetch: f.fn })).alive).toBe(true);
    expect(f.calls.map((c) => c.url)).toEqual([URL0, hop]);
    expect(f.calls[1]?.headers.range).toBe("bytes=0-0");

    const evil = fakeFetch({ [URL0]: redirect("https://evil.example/steal") });
    expect(await probe(URL0, { fetch: evil.fn })).toEqual({ alive: false, status: null, code: "host" });
    expect(evil.calls).toHaveLength(1);

    const ip = fakeFetch({ [URL0]: redirect("http://169.254.169.254/latest") });
    expect((await probe(URL0, { fetch: ip.fn })).code).toBe("host");
    expect(ip.calls).toHaveLength(1);
  });

  it("chuyển hướng tương đối được ghép theo link hiện tại", async () => {
    const f = fakeFetch({ [URL0]: redirect("/v2/file.pdf"), "https://f1.dlfl.vn/v2/file.pdf": () => new Response(null, { status: 206 }) });
    expect((await probe(URL0, { fetch: f.fn })).alive).toBe(true);
  });

  it(`quá ${MAX_REDIRECTS} lần chuyển hướng ⇒ dừng`, async () => {
    const routes: Record<string, () => Response> = {};
    for (let i = 0; i <= MAX_REDIRECTS + 1; i += 1) routes[`https://a.zdn.vn/${i}`] = redirect(`https://a.zdn.vn/${i + 1}`);
    const f = fakeFetch(routes);
    expect(await probe("https://a.zdn.vn/0", { fetch: f.fn })).toMatchObject({ alive: false, code: "redirect" });
    expect(f.calls).toHaveLength(MAX_REDIRECTS + 1);
  });

  it("3xx không có location ⇒ chết, mã redirect", async () => {
    const f = fakeFetch({ [URL0]: () => new Response(null, { status: 302 }) });
    expect(await probe(URL0, { fetch: f.fn })).toEqual({ alive: false, status: 302, code: "redirect" });
  });

  it("lỗi mạng ⇒ thử lại đúng một lần", async () => {
    let n = 0;
    const f = fakeFetch({ [URL0]: () => (n++ === 0 ? networkError() : new Response(null, { status: 206 })) });
    expect((await probe(URL0, { fetch: f.fn, retryDelayMs: 0 })).alive).toBe(true);
    expect(f.calls).toHaveLength(2);
    const dead = fakeFetch({ [URL0]: networkError });
    expect(await probe(URL0, { fetch: dead.fn, retryDelayMs: 0 })).toEqual({ alive: false, status: null, code: "network" });
    expect(dead.calls).toHaveLength(2);
  });

  it("hết giờ ⇒ chết, mã timeout, không thử lại", async () => {
    const f = fakeFetch({ [URL0]: () => { throw new DOMException("timed out", "TimeoutError"); } });
    expect(await probe(URL0, { fetch: f.fn, retryDelayMs: 0 })).toEqual({ alive: false, status: null, code: "timeout" });
    expect(f.calls).toHaveLength(1);
  });

  it("link ngoài allowlist ⇒ không gọi mạng", async () => {
    const f = fakeFetch({});
    expect(await probe("https://example.com/a.jpg", { fetch: f.fn })).toEqual({ alive: false, status: null, code: "host" });
    expect(f.calls).toHaveLength(0);
  });
});

describe("download", () => {
  const URL0 = "https://photo.zdn.vn/a.jpg";

  it("tải vào bộ nhớ, trả bytes và content-type; không gửi Range", async () => {
    const f = fakeFetch({ [URL0]: () => new Response("abc", { status: 200, headers: { "content-type": "image/jpeg" } }) });
    const got = await download(URL0, { fetch: f.fn, maxBytes: 10 });
    expect(got.bytes.toString()).toBe("abc");
    expect(got.contentType).toBe("image/jpeg");
    expect(f.calls[0]?.headers.range).toBeUndefined();
  });

  it("quá maxBytes (theo content-length hoặc khi đọc) ⇒ too_large", async () => {
    const declared = fakeFetch({ [URL0]: () => new Response("abc", { status: 200, headers: { "content-length": "999" } }) });
    await expect(download(URL0, { fetch: declared.fn, maxBytes: 10 })).rejects.toMatchObject({ code: "too_large" });
    const streamed = fakeFetch({ [URL0]: () => new Response("x".repeat(50), { status: 200 }) });
    await expect(download(URL0, { fetch: streamed.fn, maxBytes: 10 })).rejects.toMatchObject({ code: "too_large" });
  });

  it("HTTP khác 200 ⇒ MediaError http, thông báo không chứa link", async () => {
    const f = fakeFetch({ [URL0]: () => new Response(null, { status: 404 }) });
    try {
      await download(URL0, { fetch: f.fn, maxBytes: 10 });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MediaError);
      expect((error as MediaError).code).toBe("http");
      expect((error as MediaError).status).toBe(404);
      expect((error as Error).message).not.toContain("zdn.vn");
    }
  });

  it("lỗi mạng ⇒ thử lại một lần rồi thành công; chuyển ra host lạ ⇒ host", async () => {
    let n = 0;
    const f = fakeFetch({ [URL0]: () => (n++ === 0 ? networkError() : new Response("ok", { status: 200 })) });
    expect((await download(URL0, { fetch: f.fn, maxBytes: 10, retryDelayMs: 0 })).bytes.toString()).toBe("ok");
    expect(f.calls).toHaveLength(2);
    const evil = fakeFetch({ [URL0]: redirect("https://evil.example/x") });
    await expect(download(URL0, { fetch: evil.fn, maxBytes: 10 })).rejects.toMatchObject({ code: "host" });
  });
});
