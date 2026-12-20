import { mkdtemp, readdir, readFile, rm, stat, utimes, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Message } from "../../client/src/index.js";
import {
  attachmentParams, convert, download, downloadWithRetry, DownloadError, extFromContentType, isAllowedUrl, parseRef, pickSource, purgeOld,
  refOf, safeExt, sandboxed, SANDBOX_PROFILE, saveFile, type Exec,
} from "./media.js";

const msg = (over: Partial<Message> = {}): Message => ({
  msg_id: "m1", thread_id: "g1", sender_uid: "u1", sender_name: "Tâm", ts: "2026-12-16T02:30:00.123Z",
  type: "chat.photo", text: null, recalled_at: null,
  attachment: { href: "https://photo-stal-1.zdn.vn/jpg/a.jpg", params: JSON.stringify({ hd: "https://photo-stal-2.zdn.vn/jpg/hd.jpg", width: 10 }) },
  ...over,
});

describe("isAllowedUrl", () => {
  it.each([
    "https://photo-stal-1.zdn.vn/x.jpg",
    "http://file-stal-14.dlfl.vn/a/b.pdf",
    "https://file-stal-14.flchat.vn/a",
    "https://zalo-gif.zadn.vn/g.gif",
    "https://video-stal-16.dlmd.me/v.mp4",
    "https://zdn.vn/x",
  ])("cho phép %s", (url) => expect(isAllowedUrl(url)).toBe(true));

  it.each([
    "https://evil.com/x.jpg",
    "https://zdn.vn.evil.com/x",
    "https://evilzdn.vn/x",
    "ftp://photo.zdn.vn/x",
    "file:///etc/passwd",
    "https://user:pw@photo.zdn.vn/x",
    "https://photo.zdn.vn:8443/x",
    "http://127.0.0.1/x",
    "http://[::1]/x",
    "http://169.254.169.254/latest",
    "không phải link",
  ])("chặn %s", (url) => expect(isAllowedUrl(url)).toBe(false));
});

describe("parseRef, refOf", () => {
  it("đọc mã có và không có thời điểm", () => {
    expect(parseRef("g1/m1@1797388200123")).toEqual({ threadId: "g1", msgId: "m1", ms: 1797388200123 });
    expect(parseRef(" 123/456 ")).toEqual({ threadId: "123", msgId: "456" });
  });
  it.each(["g1", "g1/", "../x/m1", "g1/m1/x", "g1/m1@abc", "g1/m 1", "g1/m1;rm", "g1/m1@12"])("từ chối %s", (text) => {
    expect(parseRef(text)).toBeNull();
  });
  it("refOf ra đúng dạng parseRef đọc lại được", () => {
    expect(refOf(msg())).toBe("g1/m1@1797388200123");
    expect(parseRef(refOf(msg()))).toEqual({ threadId: "g1", msgId: "m1", ms: 1797388200123 });
  });
});

describe("pickSource", () => {
  it("ảnh ưu tiên bản hd", () => {
    expect(pickSource(msg())).toEqual({ ok: true, kind: "photo", url: "https://photo-stal-2.zdn.vn/jpg/hd.jpg" });
  });
  it("hd không hợp lệ thì dùng href", () => {
    const m = msg({ attachment: { href: "https://photo-stal-1.zdn.vn/a.jpg", params: JSON.stringify({ hd: "https://evil.com/x" }) } });
    expect(pickSource(m)).toMatchObject({ ok: true, url: "https://photo-stal-1.zdn.vn/a.jpg" });
  });
  it("params hỏng thì vẫn dùng href", () => {
    const m = msg({ attachment: { href: "https://photo-stal-1.zdn.vn/a.jpg", params: "{hỏng" } });
    expect(pickSource(m)).toMatchObject({ ok: true, url: "https://photo-stal-1.zdn.vn/a.jpg" });
    expect(attachmentParams({ params: "{hỏng" })).toEqual({});
  });
  it("file lấy đuôi từ fileExt, tên, cỡ khai báo", () => {
    const m = msg({ type: "share.file", attachment: { href: "https://file-stal-1.dlfl.vn/x", title: "Báo giá v2.PDF", params: JSON.stringify({ fileExt: "pdf", fileSize: "2048" }) } });
    expect(pickSource(m)).toEqual({ ok: true, kind: "file", url: "https://file-stal-1.dlfl.vn/x", ext: "pdf", name: "Báo giá v2.PDF", declaredBytes: 2048 });
  });
  it("fileExt độc hại thì bỏ, lấy từ tên; tên cũng độc hại thì không có đuôi", () => {
    const bad = msg({ type: "share.file", attachment: { href: "https://file-stal-1.dlfl.vn/x", title: "a.xlsx", params: JSON.stringify({ fileExt: "../sh" }) } });
    expect(pickSource(bad)).toMatchObject({ ext: "xlsx" });
    const worse = msg({ type: "share.file", attachment: { href: "https://file-stal-1.dlfl.vn/x", title: "a.s;rm", params: JSON.stringify({ fileExt: "sh;rm" }) } });
    expect(pickSource(worse)).not.toHaveProperty("ext");
  });
  it("host lạ thì không tải", () => {
    expect(pickSource(msg({ attachment: { href: "https://evil.com/a.jpg" } }))).toMatchObject({ ok: false, reason: "không có link hợp lệ tới máy chủ Zalo" });
  });
  it("video, ghi âm, sticker, tin chữ, tin thu hồi: không tải", () => {
    expect(pickSource(msg({ type: "chat.video.msg" }))).toMatchObject({ ok: false, kind: "video" });
    expect(pickSource(msg({ type: "chat.voice" }))).toMatchObject({ ok: false, kind: "voice" });
    expect(pickSource(msg({ type: "chat.sticker" }))).toMatchObject({ ok: false, kind: "sticker" });
    expect(pickSource(msg({ type: "webchat" }))).toMatchObject({ ok: false, kind: null });
    expect(pickSource(msg({ recalled_at: "2026-12-16T03:00:00Z" }))).toMatchObject({ ok: false, reason: "tin đã thu hồi" });
  });
});

describe("sandboxed", () => {
  it("macOS: bọc trong sandbox-exec cấm mạng ra ngoài", () => {
    expect(sandboxed("soffice", ["--headless", "/t/a.xlsx"], "darwin")).toEqual([
      "/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)(deny network-outbound (remote ip))", "soffice", "--headless", "/t/a.xlsx"],
    ]);
    expect(SANDBOX_PROFILE).toContain("deny network-outbound");
  });
  it("máy khác: chạy thẳng", () => {
    expect(sandboxed("pdftotext", ["a"], "linux")).toEqual(["pdftotext", ["a"]]);
  });
});

describe("safeExt, extFromContentType", () => {
  it("chỉ giữ a-z0-9 tối đa 5 ký tự", () => {
    expect(safeExt(".PDF")).toBe("pdf");
    expect(safeExt("toolong")).toBeUndefined();
    expect(safeExt("a/b")).toBeUndefined();
    expect(safeExt(3)).toBeUndefined();
  });
  it("đổi content-type quen thuộc", () => {
    expect(extFromContentType("image/jpg")).toBe("jpg");
    expect(extFromContentType("application/vnd.ms-excel; charset=x")).toBe("xls");
    expect(extFromContentType("application/x-whatever")).toBeUndefined();
    expect(extFromContentType(null)).toBeUndefined();
  });
});

type Reply = { status: number; headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer> | string };

function fakeFetch(routes: Record<string, Reply | (() => Reply)>) {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    expect(init?.redirect).toBe("manual");
    const route = routes[url];
    if (!route) throw new TypeError("fetch failed");
    const r = typeof route === "function" ? route() : route;
    return new Response(r.body ?? null, { status: r.status, headers: r.headers ?? {} });
  }) as typeof fetch;
  return { fn, calls };
}

describe("download", () => {
  it("tải bình thường", async () => {
    const { fn } = fakeFetch({ "https://a.zdn.vn/x": { status: 200, headers: { "content-type": "image/jpeg" }, body: "abc" } });
    const result = await download("https://a.zdn.vn/x", fn);
    expect(result.bytes.toString()).toBe("abc");
    expect(result.contentType).toBe("image/jpeg");
  });
  it("theo chuyển hướng sang host Zalo khác (link tương đối cũng được)", async () => {
    const { fn, calls } = fakeFetch({
      "https://file-stal-14.dlfl.vn/x": { status: 301, headers: { location: "https://file-stal-14.flchat.vn/y" } },
      "https://file-stal-14.flchat.vn/y": { status: 302, headers: { location: "/z" } },
      "https://file-stal-14.flchat.vn/z": { status: 200, body: "ok" },
    });
    expect((await download("https://file-stal-14.dlfl.vn/x", fn)).bytes.toString()).toBe("ok");
    expect(calls).toHaveLength(3);
  });
  it("chặn chuyển hướng ra host lạ, không gọi tới host đó", async () => {
    const { fn, calls } = fakeFetch({ "https://a.zdn.vn/x": { status: 302, headers: { location: "http://169.254.169.254/meta" } } });
    await expect(download("https://a.zdn.vn/x", fn)).rejects.toThrow("link không thuộc máy chủ Zalo");
    expect(calls).toEqual(["https://a.zdn.vn/x"]);
  });
  it("chặn link đầu vào lạ, không gọi mạng", async () => {
    const { fn, calls } = fakeFetch({});
    await expect(download("https://evil.com/x", fn)).rejects.toBeInstanceOf(DownloadError);
    expect(calls).toEqual([]);
  });
  it("chuyển hướng vòng lặp thì dừng", async () => {
    const { fn, calls } = fakeFetch({ "https://a.zdn.vn/x": { status: 302, headers: { location: "https://a.zdn.vn/x" } } });
    await expect(download("https://a.zdn.vn/x", fn)).rejects.toThrow("chuyển hướng quá nhiều lần");
    expect(calls).toHaveLength(6);
  });
  it("3xx không có location", async () => {
    const { fn } = fakeFetch({ "https://a.zdn.vn/x": { status: 302 } });
    await expect(download("https://a.zdn.vn/x", fn)).rejects.toThrow("không kèm địa chỉ mới");
  });
  it("content-length vượt giới hạn thì không đọc", async () => {
    const { fn } = fakeFetch({ "https://a.zdn.vn/x": { status: 200, headers: { "content-length": "999999" }, body: "abc" } });
    await expect(download("https://a.zdn.vn/x", fn, { maxBytes: 100 })).rejects.toThrow("file lớn hơn");
  });
  it("không khai content-length mà tải quá giới hạn thì dừng", async () => {
    const { fn } = fakeFetch({ "https://a.zdn.vn/x": () => ({ status: 200, body: new Uint8Array(150) }) });
    await expect(download("https://a.zdn.vn/x", fn, { maxBytes: 100 })).rejects.toThrow("file lớn hơn");
  });
  it("404 báo link hết hạn, 500 báo mã lỗi", async () => {
    const { fn } = fakeFetch({ "https://a.zdn.vn/gone": { status: 404 }, "https://a.zdn.vn/err": { status: 500 } });
    await expect(download("https://a.zdn.vn/gone", fn)).rejects.toThrow("link đã hết hạn");
    await expect(download("https://a.zdn.vn/err", fn)).rejects.toThrow("HTTP 500");
  });
  it("lỗi mạng: báo kèm mã lỗi, đánh dấu thử lại được", async () => {
    const fn = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); }) as typeof fetch;
    await expect(download("https://a.zdn.vn/x", fn)).rejects.toMatchObject({ message: "lỗi mạng khi tải (ECONNRESET)", retryable: true });
  });
  it("mã lỗi lạ thì không in", async () => {
    const fn = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "x; rm -rf" } }); }) as typeof fetch;
    await expect(download("https://a.zdn.vn/x", fn)).rejects.toThrow(/^lỗi mạng khi tải$/);
  });
  it("downloadWithRetry thử lại một lần khi lỗi mạng", async () => {
    let n = 0;
    const fn = (async () => {
      n++;
      if (n === 1) throw new TypeError("fetch failed");
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    expect((await downloadWithRetry("https://a.zdn.vn/x", fn, { retryDelayMs: 0 })).bytes.toString()).toBe("ok");
    expect(n).toBe(2);
  });
  it("downloadWithRetry không thử lại lỗi HTTP hay host lạ", async () => {
    const { fn, calls } = fakeFetch({ "https://a.zdn.vn/x": { status: 404 } });
    await expect(downloadWithRetry("https://a.zdn.vn/x", fn, { retryDelayMs: 0 })).rejects.toThrow("hết hạn");
    expect(calls).toHaveLength(1);
    const lost = fakeFetch({});
    await expect(downloadWithRetry("https://a.zdn.vn/y", lost.fn, { retryDelayMs: 0 })).rejects.toThrow("lỗi mạng");
    expect(lost.calls).toHaveLength(2);
  });
});

describe("file tạm và đổi định dạng", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "zg-test-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("saveFile ghi quyền 600 và không ghi đè", async () => {
    const path = await saveFile(root, "m1", "pdf", Buffer.from("x"));
    expect(path).toBe(join(root, "m1.pdf"));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(saveFile(root, "m1", "pdf", Buffer.from("y"))).rejects.toThrow();
    expect(await readFile(path, "utf8")).toBe("x");
  });

  it("purgeOld chỉ xoá thư mục cũ hơn 60 phút", async () => {
    const now = new Date();
    await mkdir(join(root, "x-old"));
    await mkdir(join(root, "x-new"));
    const old = new Date(now.getTime() - 61 * 60_000);
    await utimes(join(root, "x-old"), old, old);
    expect(await purgeOld(root, now)).toBe(1);
    expect(await readdir(root)).toEqual(["x-new"]);
    expect(await purgeOld(join(root, "không-có"), now)).toBe(0);
  });

  const recorder = (ok = true) => {
    const calls: { command: string; args: string[] }[] = [];
    const exec: Exec = async (command, args) => {
      calls.push({ command, args });
      if (ok && command === "soffice") {
        const outDir = args[args.indexOf("--outdir") + 1]!;
        await writeFile(join(outDir, "bang-Sheet2.csv"), "b");
        await writeFile(join(outDir, "bang-Sheet1.csv"), "a");
      }
      return ok;
    };
    return { calls, exec };
  };

  it("ảnh nhỏ dạng quen thì giữ nguyên, ảnh lớn hay heic thì thu nhỏ", async () => {
    const r = recorder();
    expect(await convert(root, join(root, "m.jpg"), "jpg", 1000, r.exec)).toEqual({ textPaths: [], imagePath: join(root, "m.jpg") });
    expect(r.calls).toEqual([]);
    expect(await convert(root, join(root, "m.jpg"), "jpg", 5_000_000, r.exec)).toEqual({ textPaths: [], imagePath: join(root, "m.view.jpg") });
    expect(await convert(root, join(root, "h.heic"), "heic", 1000, r.exec)).toMatchObject({ imagePath: join(root, "h.view.jpg") });
    expect(r.calls.map((c) => c.command)).toEqual(["sips", "sips"]);
    expect(r.calls[0]!.args).toEqual(["-Z", "2000", "-s", "format", "jpeg", join(root, "m.jpg"), "--out", join(root, "m.view.jpg")]);
  });

  it("thu nhỏ hỏng thì trả ảnh gốc kèm ghi chú", async () => {
    expect(await convert(root, join(root, "m.png"), "png", 5_000_000, recorder(false).exec))
      .toEqual({ textPaths: [], imagePath: join(root, "m.png"), note: "không thu nhỏ được ảnh, mở file gốc" });
  });

  it("pdf, docx ra file chữ; lệnh hỏng thì ghi chú", async () => {
    const r = recorder();
    expect(await convert(root, join(root, "a.pdf"), "pdf", 10, r.exec)).toEqual({ textPaths: [join(root, "a.txt")] });
    expect(await convert(root, join(root, "b.docx"), "docx", 10, r.exec)).toEqual({ textPaths: [join(root, "b.txt")] });
    expect(r.calls.map((c) => c.command)).toEqual(["pdftotext", "textutil"]);
    expect(await convert(root, join(root, "a.pdf"), "pdf", 10, recorder(false).exec)).toMatchObject({ textPaths: [], note: expect.stringContaining("đọc thẳng PDF") });
  });

  it("bảng tính ra CSV từng sheet bằng hồ sơ LibreOffice riêng", async () => {
    const r = recorder();
    const result = await convert(root, join(root, "bang.xlsx"), "xlsx", 10, r.exec);
    expect(result.textPaths).toEqual([join(root, "csv", "bang-Sheet1.csv"), join(root, "csv", "bang-Sheet2.csv")]);
    expect(r.calls[0]!.args[0]).toBe(`-env:UserInstallation=file://${join(root, "lo-profile")}`);
    expect(r.calls[0]!.args).toContain("--headless");
  });

  it("không có LibreOffice thì ghi chú; csv dùng luôn; zip không mở", async () => {
    expect(await convert(root, join(root, "b.xls"), "xls", 10, recorder(false).exec)).toMatchObject({ textPaths: [], note: expect.stringContaining("LibreOffice") });
    expect(await convert(root, join(root, "c.csv"), "csv", 10, recorder().exec)).toEqual({ textPaths: [join(root, "c.csv")] });
    const r = recorder();
    expect(await convert(root, join(root, "d.zip"), "zip", 10, r.exec)).toEqual({ textPaths: [], note: "loại .zip không mở, không giải nén" });
    expect(r.calls).toEqual([]);
  });
});
