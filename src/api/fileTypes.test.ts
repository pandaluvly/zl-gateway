import { describe, expect, it } from "vitest";
import { aac, docx, exe, gif, jpeg, mp4, MSI_CLSID, ole, zipWith, pdf, png, pptx, webpExtended, webpLossless, webpLossy, xlsx, zip } from "../test/fileFixtures.js";
import { fileRulesFromContext } from "../zalo/client.js";
import { checkFile, checkMediaUpload, checkUpload, FileTypeError, imageDimensions, isPlainText, sniffMediaType, validFilename, zipEntryNames } from "./fileTypes.js";

describe("checkFile", () => {
  it.each([
    ["anh.jpg", "image/jpeg", jpeg(1280, 720), { kind: "image", width: 1280, height: 720 }],
    ["anh.JPEG", "image/jpeg", jpeg(3, 4, 0xc2), { kind: "image", width: 3, height: 4 }],
    ["anh.png", "image/png", png(800, 600), { kind: "image", width: 800, height: 600 }],
    ["anh.gif", "image/gif", gif(320, 240), { kind: "image", width: 320, height: 240 }],
    ["anh.webp", "image/webp", webpLossy(640, 480), { kind: "image", width: 640, height: 480 }],
    ["anh.webp", "image/webp", webpLossless(1001, 257), { kind: "image", width: 1001, height: 257 }],
    ["anh.webp", "image/webp", webpExtended(4000, 3000), { kind: "image", width: 4000, height: 3000 }],
    ["bao-gia.pdf", "application/pdf", pdf(), { kind: "file", width: null, height: null }],
    ["cu.doc", "application/msword", ole(), { kind: "file" }],
    ["cu.xls", "application/vnd.ms-excel", ole("Workbook"), { kind: "file" }],
    ["cu.xls", "application/vnd.ms-excel", ole("Book"), { kind: "file" }],
    ["cu.ppt", "application/vnd.ms-powerpoint", ole("PowerPoint Document"), { kind: "file" }],
    ["moi.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", docx(), { kind: "file" }],
    ["moi.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsx(), { kind: "file" }],
    ["moi.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", pptx(), { kind: "file" }],
    ["ghi-chu.txt", "text/plain; charset=utf-8", Buffer.from("Chào anh, em gửi ạ\n"), { kind: "file", mediaType: "text/plain" }],
    ["bang.csv", "TEXT/CSV", Buffer.from("tên,giá\nbánh,163000\n"), { kind: "file", mediaType: "text/csv" }],
    ["goi.zip", "application/zip", zip("a.txt"), { kind: "file" }],
    ["co-chu-thich.zip", "application/zip", zipWith(["a.txt", "bao-gia/Báo giá.pdf"], Buffer.from("ghi chú")), { kind: "file" }],
  ])("accepts %s as %s", (filename, mediaType, bytes, expected) => {
    expect(checkFile(filename, mediaType, bytes)).toMatchObject(expected);
  });

  it.each([
    ["loại ngoài danh sách", "app.exe", "application/x-msdownload", exe()],
    ["exe đổi đuôi thành pdf", "bao-gia.pdf", "application/pdf", exe()],
    ["exe đổi đuôi thành txt", "ghi-chu.txt", "text/plain", exe()],
    ["script đổi đuôi thành txt", "chay.txt", "text/plain", Buffer.from("#!/bin/sh\nrm -rf /\n")],
    ["byte không khớp media_type", "anh.png", "image/png", jpeg(10, 10)],
    ["đuôi không khớp media_type", "anh.png", "image/jpeg", jpeg(10, 10)],
    ["không có đuôi", "anh", "image/jpeg", jpeg(10, 10)],
    ["zip thường khai là docx", "moi.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", zip("a.txt")],
    ["xlsx khai là docx", "moi.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx()],
    ["txt không phải UTF-8", "ghi-chu.txt", "text/plain", Buffer.from([0x43, 0x68, 0xe0, 0x6f])],
    ["ảnh không đọc được cỡ", "anh.png", "image/png", png(10, 10).subarray(0, 20)],
    ["ảnh cỡ 0", "anh.gif", "image/gif", gif(0, 10)],
    ["jpeg không có SOF", "anh.jpg", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
    ["apk (zip) khai là zip nhưng đuôi apk", "app.apk", "application/zip", zip("classes.dex")],
    ["apk đổi đuôi thành zip", "app.zip", "application/zip", zip("AndroidManifest.xml", "classes.dex", "res/a.png")],
    ["jar đổi đuôi thành zip", "tool.zip", "application/zip", zip("META-INF/MANIFEST.MF", "a/B.class")],
    ["ipa đổi đuôi thành zip", "app.zip", "application/zip", zip("Payload/App.app/Info.plist")],
    ["zip chứa exe", "goi.zip", "application/zip", zip("docs/a.txt", "setup.EXE")],
    ["zip lồng zip", "goi.zip", "application/zip", zip("a.txt", "inner.zip")],
    ["gói ứng dụng macOS", "goi.zip", "application/zip", zip("Foo.app/", "Foo.app/Contents/MacOS/Foo")],
    ["bản ghi kết thúc giả trong chú thích che jar", "tool.zip", "application/zip",
      zipWith(["META-INF/MANIFEST.MF", "a/B.class"], (() => { const fake = Buffer.alloc(22); fake.writeUInt32LE(0x06054b50, 0); return fake; })())],
    ["chú thích chứa thư mục trung tâm giả", "tool.zip", "application/zip",
      zipWith(["a.txt"], Buffer.concat([Buffer.from([0x50, 0x4b, 0x01, 0x02]), Buffer.alloc(42)]))],
    ["header cục bộ ẩn ngoài thư mục trung tâm", "goi.zip", "application/zip",
      Buffer.concat([zip("a.txt").subarray(0, 0), (() => { const hidden = Buffer.alloc(30); hidden.writeUInt32LE(0x04034b50, 0); hidden.writeUInt16LE(11, 26); return Buffer.concat([hidden, Buffer.from("classes.dex")]); })(), zip("a.txt")])],
    ["docx chứa macro chạy được", "moi.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", zip("[Content_Types].xml", "word/document.xml", "word/run.bat")],
    ["zip hỏng không đọc được thư mục trung tâm", "goi.zip", "application/zip", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40)])],
    ["msi đổi đuôi thành doc", "cu.doc", "application/msword", ole("WordDocument", MSI_CLSID)],
    ["msi đổi đuôi thành xls", "cu.xls", "application/vnd.ms-excel", ole("Workbook", MSI_CLSID)],
    ["ole không có luồng Word khai là doc", "cu.doc", "application/msword", ole("Workbook")],
  ])("rejects %s", (_label, filename, mediaType, bytes) => {
    expect(() => checkFile(filename, mediaType, bytes)).toThrow(FileTypeError);
  });

  it("never puts the file name or content into the error", () => {
    try {
      checkFile("bí-mật.pdf", "application/pdf", Buffer.from("nội dung riêng"));
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain("bí-mật");
      expect(String(error)).not.toContain("nội dung");
    }
  });
});

describe("helpers", () => {
  it("validates file names", () => {
    for (const ok of ["bao-gia.pdf", "Báo giá tháng 12.xlsx", "a".repeat(196) + ".pdf"]) expect(validFilename(ok), ok).toBe(true);
    for (const bad of ["", " a.pdf", "a.pdf ", "../a.pdf", "a/b.pdf", "a\\b.pdf", "a\nb.pdf", "a\u0000.pdf", "a\u0085.pdf", "anh\u202Efdp.exe", "a\u2066b.pdf", "..", "a".repeat(201)]) {
      expect(validFilename(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("checks plain text", () => {
    expect(isPlainText(Buffer.from("Tiếng Việt có dấu"))).toBe(true);
    expect(isPlainText(Buffer.from([0x61, 0x00, 0x62]))).toBe(false);
    expect(isPlainText(Buffer.from("MZ chữ"))).toBe(false);
  });

  it("sniffs downloads by their first bytes", () => {
    expect(sniffMediaType(pdf())).toBe("application/pdf");
    expect(sniffMediaType(jpeg(1, 1))).toBe("image/jpeg");
    expect(sniffMediaType(png(1, 1))).toBe("image/png");
    expect(sniffMediaType(gif(1, 1))).toBe("image/gif");
    expect(sniffMediaType(webpLossy(1, 1))).toBe("image/webp");
    expect(sniffMediaType(docx())).toBe("application/zip");
    expect(sniffMediaType(Buffer.from("chữ"))).toBeNull();
  });

  it("does not read dimensions of a non-image", () => {
    expect(imageDimensions("application/pdf", pdf())).toBeNull();
  });
});

describe("zipEntryNames limits", () => {
  it("rejects quickly a 20 MB file full of zip signatures in front of a valid zip, without building huge name lists", () => {
    const flood = Buffer.alloc(20 * 1024 * 1024);
    for (let i = 0; i + 4 <= flood.length; i += 4) flood.writeUInt32LE(0x04034b50, i);
    const tail = zip("a.txt");
    // Dời offset thư mục trung tâm theo phần chèn phía trước để zip vẫn đúng cấu trúc.
    const shifted = Buffer.from(tail);
    const eocd = shifted.length - 22;
    shifted.writeUInt32LE(shifted.readUInt32LE(eocd + 16) + flood.length, eocd + 16);
    const started = Date.now();
    expect(zipEntryNames(Buffer.concat([flood, shifted]))).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("rejects a crafted file repeating long duplicate names", () => {
    const name = "a".repeat(0xffff);
    const block = Buffer.alloc(30); block.writeUInt32LE(0x04034b50, 0); block.writeUInt16LE(name.length, 26);
    const one = Buffer.concat([block, Buffer.from(name)]);
    const flood = Buffer.concat(Array.from({ length: 300 }, () => one));
    const tail = Buffer.from(zip("a.txt"));
    const eocd = tail.length - 22;
    tail.writeUInt32LE(tail.readUInt32LE(eocd + 16) + flood.length, eocd + 16);
    const started = Date.now();
    expect(zipEntryNames(Buffer.concat([flood, tail]))).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("still reads a normal zip with many entries", () => {
    const names = Array.from({ length: 2000 }, (_, index) => `anh/${index}.jpg`);
    expect(zipEntryNames(zip(...names))?.length).toBe(2000);
  });
});

describe("checkUpload (mọi đuôi)", () => {
  it("accepts unknown extensions with harmless content, keeping a well-formed declared type", () => {
    expect(checkUpload("robot.ex5", "application/octet-stream", Buffer.from("EX5\0data"))).toEqual({ kind: "file", mediaType: "application/octet-stream", width: null, height: null });
    expect(checkUpload("clip.mp4", "video/mp4", Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]))).toMatchObject({ kind: "file", mediaType: "video/mp4" });
    expect(checkUpload("a.mq5", "bậy bạ", Buffer.from("int x;"))).toMatchObject({ mediaType: "application/octet-stream" });
  });

  it("refuses blocked extensions, programs, and files without an extension", () => {
    for (const name of ["a.exe", "a.APK", "a.sh", "a.js", "a.html", "a.svg", "a.dmg", "khong-duoi"]) {
      expect(() => checkUpload(name, "application/octet-stream", Buffer.from("x")), name).toThrow(FileTypeError);
    }
    for (const head of [Buffer.from("MZ\x90\0"), Buffer.from("\x7fELF"), Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from("#!/usr/bin/env node")]) {
      expect(() => checkUpload("a.bin", "application/octet-stream", head)).toThrow(FileTypeError);
    }
  });

  it("refuses Zalo's restricted extensions", () => {
    expect(() => checkUpload("a.xyz", "application/octet-stream", Buffer.from("x"), { restrictedExts: ["xyz"], maxFileBytes: null })).toThrow(/Zalo/);
  });

  it("checks known extensions by their own rule, even when the declared type is generic", () => {
    expect(checkUpload("a.pdf", "application/octet-stream", pdf())).toMatchObject({ mediaType: "application/pdf" });
    expect(() => checkUpload("a.pdf", "application/octet-stream", Buffer.from("not pdf"))).toThrow(FileTypeError);
    expect(() => checkUpload("a.jpg", "image/jpeg", png(1, 1))).toThrow(FileTypeError);
  });
});

describe("fileRulesFromContext", () => {
  it("reads Zalo's sharefile settings", () => {
    expect(fileRulesFromContext({ settings: { features: { sharefile: { restricted_ext_file: ["EXE", ".bat"], max_size_share_file_v3: 2048 } } } }))
      .toEqual({ restrictedExts: ["exe", "bat"], maxFileBytes: 2048 * 1024 * 1024 });
    expect(fileRulesFromContext({ settings: { features: { sharefile: { restricted_ext_file: "exe,bat" } } } })).toEqual({ restrictedExts: ["exe", "bat"], maxFileBytes: null });
    expect(fileRulesFromContext({})).toBeNull();
    expect(fileRulesFromContext(null)).toBeNull();
  });
});

describe("checkMediaUpload", () => {
  it("reads the type from the bytes, and tells aac from mp3", () => {
    expect(checkMediaUpload("voice", "a.M4A", mp4("M4A "))).toEqual({ kind: "file", mediaType: "audio/mp4", width: null, height: null });
    expect(checkMediaUpload("voice", "a.aac", aac())).toMatchObject({ mediaType: "audio/aac" });
    // Khung mp3 cũng mở đầu bằng 0xFF, khác ở hai bit layer.
    expect(() => checkMediaUpload("voice", "a.aac", Buffer.from([0xff, 0xfb, 0x90, 0x00, 0, 0, 0, 0]))).toThrow(FileTypeError);
    expect(checkMediaUpload("video", "a.mp4", mp4("mp42"))).toMatchObject({ kind: "file", mediaType: "video/mp4" });
    expect(checkMediaUpload("video", "a.png", png(8, 9))).toEqual({ kind: "image", mediaType: "image/png", width: 8, height: 9 });
    expect(() => checkMediaUpload("video", "a.mp4", mp4("isom").subarray(0, 10))).toThrow(FileTypeError);
    expect(() => checkMediaUpload("video", "a", mp4("isom"))).toThrow(FileTypeError);
  });

  it("obeys the extensions Zalo forbids for the account", () => {
    expect(() => checkMediaUpload("voice", "a.m4a", mp4("M4A "), { restrictedExts: ["m4a"], maxFileBytes: null })).toThrow(FileTypeError);
  });
});
