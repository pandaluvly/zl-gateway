// Loại file nhận làm tệp kèm của nháp (spec 2026-12-18 §3.2): danh sách đóng, kiểm bằng mấy byte đầu (magic bytes) chứ không tin
// `media_type` hay đuôi do app khai. Đọc width/height từ header ảnh (jpeg, png, gif, webp) bằng parser tự viết, không thêm thư viện.
// Không có loại nào chạy được: exe, script… không nằm trong danh sách. Gói cài đặt mang vỏ của loại được nhận (apk/jar/ipa là zip,
// msi là OLE) cũng bị từ chối khi đổi đuôi: zip xét tên mục, OLE xét CLSID gốc và luồng dữ liệu.

export type FileKind = "image" | "file";
export type MediaType =
  | "image/jpeg" | "image/png" | "image/webp" | "image/gif"
  | "application/pdf" | "application/msword" | "application/vnd.ms-excel" | "application/vnd.ms-powerpoint"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  | "text/plain" | "text/csv" | "application/zip";

type Rule = Readonly<{ kind: FileKind; exts: readonly string[]; matches: (bytes: Buffer) => boolean }>;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ascii = (bytes: Buffer, start: number, end: number): string => bytes.subarray(start, end).toString("latin1");

const isJpeg = (b: Buffer): boolean => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Buffer): boolean => b.length >= 8 && b.subarray(0, 8).equals(PNG);
const isGif = (b: Buffer): boolean => b.length >= 6 && /^GIF8[79]a$/.test(ascii(b, 0, 6));
const isWebp = (b: Buffer): boolean => b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP";
const isPdf = (b: Buffer): boolean => b.length >= 5 && ascii(b, 0, 5) === "%PDF-";
const isOle = (b: Buffer): boolean => b.length >= 8 && b.subarray(0, 8).equals(OLE);
/** Zip thường (PK\3\4) hoặc zip rỗng (PK\5\6). */
const isZip = (b: Buffer): boolean => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b
  && ((b[2] === 0x03 && b[3] === 0x04) || (b[2] === 0x05 && b[3] === 0x06));

/** Đọc tên một mục ở vị trí `offset` (header cục bộ: tên ở +30, độ dài ở +26; thư mục trung tâm: tên ở +46, độ dài ở +28). */
function nameAt(b: Buffer, offset: number, lengthAt: number, nameAt: number): string | null {
  if (offset + nameAt > b.length) return null;
  const length = b.readUInt16LE(offset + lengthAt);
  if (offset + nameAt + length > b.length) return null;
  return b.subarray(offset + nameAt, offset + nameAt + length).toString("utf8");
}

/**
 * Tên các mục trong zip, null khi cấu trúc không chặt.
 *
 * Mỗi trình đọc zip (Java, Android, unzip, Windows) có thể nhìn một file theo cách khác nhau: có đứa đọc thư mục trung tâm,
 * có đứa đọc lần lượt các header cục bộ, và có thể có bản ghi kết thúc (EOCD) giả giấu trong phần chú thích. Nên:
 * - bản ghi kết thúc phải nằm ĐÚNG cuối file (22 byte + độ dài chú thích), chỉ một đĩa, thư mục trung tâm nằm sát ngay trước nó;
 *   phần chú thích không được chứa chữ ký zip nào khác;
 * - tên trả về là HỢP của mọi cách nhìn: mọi chữ ký header cục bộ (PK\3\4) và mọi chữ ký thư mục trung tâm (PK\1\2) tìm thấy
 *   ở bất kỳ đâu trong file. Chữ ký tình cờ nằm trong dữ liệu nén chỉ cho ra tên rác, không làm file sạch thành bị chặn trừ khi
 *   rác đó trùng đúng một đuôi bị cấm, rất hiếm, và chặn nhầm thì an toàn hơn nhận nhầm.
 */
export const MAX_ZIP_SIGNATURES = 65_535;
/** Tổng độ dài (ký tự) các tên khác nhau. */
export const MAX_ZIP_NAME_CHARS = 1_000_000;
/** Tổng byte tên phải giải mã trong bước quét chữ ký, tính cả tên trùng. Zip thật có hơn khoảng 32.000 mục có thể bị từ chối. */
export const MAX_ZIP_DECODED_BYTES = 16_000_000;

export function zipEntryNames(b: Buffer): string[] | null {
  if (b.length < 22) return null;
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 0xffff); i -= 1) {
    if (b.readUInt32LE(i) !== 0x06054b50) continue;
    if (i + 22 + b.readUInt16LE(i + 20) === b.length) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const disk = b.readUInt16LE(eocd + 4), cdDisk = b.readUInt16LE(eocd + 6);
  const onDisk = b.readUInt16LE(eocd + 8), total = b.readUInt16LE(eocd + 10);
  const cdSize = b.readUInt32LE(eocd + 12), cdOffset = b.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || onDisk !== total || cdOffset + cdSize !== eocd) return null;
  const comment = b.subarray(eocd + 22);
  const SIGNATURES = [[1, 2], [3, 4], [5, 6], [6, 6], [6, 7], [7, 8]];
  if (SIGNATURES.some(([a, c]) => comment.includes(Buffer.from([0x50, 0x4b, a!, c!])))) return null;

  const names: string[] = [];
  let offset = cdOffset;
  for (let n = 0; n < total; n += 1) {
    if (offset + 46 > eocd || b.readUInt32LE(offset) !== 0x02014b50) return null;
    const name = nameAt(b, offset, 28, 46);
    if (name === null) return null;
    names.push(name);
    offset += 46 + b.readUInt16LE(offset + 28) + b.readUInt16LE(offset + 30) + b.readUInt16LE(offset + 32);
  }
  if (offset !== eocd) return null;

  // Trần cho bước quét: file dựng sẵn toàn chữ ký `PK..` có thể cho hàng triệu vị trí, mỗi vị trí một tên dài tới 64 KB.
  // Vượt trần thì coi là không đọc được (từ chối), không cố gom tiếp.
  const seen = new Set(names);
  let hits = 0;
  let nameChars = 0;
  let decodedBytes = 0;
  for (const [signature, lengthAt, at] of [[Buffer.from([0x50, 0x4b, 0x03, 0x04]), 26, 30], [Buffer.from([0x50, 0x4b, 0x01, 0x02]), 28, 46]] as const) {
    for (let i = b.indexOf(signature); i >= 0; i = b.indexOf(signature, i + 1)) {
      hits += 1;
      if (hits > MAX_ZIP_SIGNATURES) return null;
      // Đếm byte trước khi giải mã, kể cả tên trùng: tổng byte phải giải mã có trần, không chỉ số tên khác nhau.
      if (i + at <= b.length) decodedBytes += b.readUInt16LE(i + lengthAt);
      if (decodedBytes > MAX_ZIP_DECODED_BYTES) return null;
      const name = nameAt(b, i, lengthAt, at);
      if (name === null || name === "" || seen.has(name)) continue;
      nameChars += name.length;
      if (nameChars > MAX_ZIP_NAME_CHARS) return null;
      seen.add(name);
    }
  }
  return [...seen];
}

// Gói cài đặt, file chạy được và file nén lồng (không xét được bên trong), nằm trong zip hay chính là zip (apk, jar, ipa, xpi đều là zip):
// có mục nào khớp thì từ chối cả file. `.app/` là thư mục gói ứng dụng macOS và iOS (mục bên trong không mang đuôi .app).
const EXECUTABLE_ENTRY = new RegExp([
  String.raw`(^|/)(AndroidManifest\.xml|classes\d*\.dex|META-INF/MANIFEST\.MF|vbaProject\.bin)$`,
  String.raw`(^|/)[^/]+\.(app|framework|appex)(/|$)`,
  String.raw`\.(exe|msi|msp|mst|scr|com|pif|bat|cmd|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|jar|jnlp|apk|aab|xapk|ipa|dmg|pkg|mpkg|sh|command|py|pyw|pl|rb|lnk|dll|sys|cpl|reg|chm|gadget|appx|appxbundle|msix|msixbundle|deb|rpm|run|elf|so|dylib|iso|img|vhd|vhdx)$`,
  String.raw`\.(zip|rar|7z|tar|gz|tgz|bz2|xz|cab|arj|lzh|z)$`,
].join("|"), "i");

/** Zip nhận được: đọc được thư mục trung tâm và không có mục nào là file chạy được hay dấu của gói cài đặt. */
/** Tên mục của một zip nhận được; null khi không phải zip, đọc không được, hay có mục chạy được. */
function safeZipNames(b: Buffer): string[] | null {
  if (!isZip(b)) return null;
  const names = zipEntryNames(b);
  return names !== null && !names.some((name) => EXECUTABLE_ENTRY.test(name)) ? names : null;
}

const isSafeZip = (b: Buffer): boolean => safeZipNames(b) !== null;

/** File Office mới là zip có `[Content_Types].xml` và thư mục riêng (`word/`, `xl/`, `ppt/`). */
const isOoxml = (folder: string) => (b: Buffer): boolean => {
  const names = safeZipNames(b);
  return names !== null && names.includes("[Content_Types].xml") && names.some((name) => name.startsWith(folder));
};

// CLSID gốc của bộ cài Windows (msi, msp, mst) trong file OLE, dạng byte little-endian: {000C108x-0000-0000-C000-000000000046}.
const MSI_CLSID_TAIL = Buffer.from([0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46]);

/** CLSID của mục gốc (Root Entry) trong file OLE; null khi header hỏng. */
function oleRootClsid(b: Buffer): Buffer | null {
  if (b.length < 512) return null;
  const sectorShift = b.readUInt16LE(0x1e);
  if (sectorShift !== 9 && sectorShift !== 12) return null;
  const sectorSize = 1 << sectorShift;
  const firstDirSector = b.readUInt32LE(0x30);
  const root = (firstDirSector + 1) * sectorSize;
  if (root + 128 > b.length) return null;
  return b.subarray(root + 0x50, root + 0x60);
}

/**
 * File Office cũ: là OLE, CLSID gốc không phải của bộ cài Windows, và có luồng dữ liệu đúng loại
 * (`WordDocument`, `Workbook`/`Book`, `PowerPoint Document`; tên luồng lưu dạng UTF-16LE).
 */
const isOleOffice = (...streams: string[]) => (b: Buffer): boolean => {
  if (!isOle(b)) return false;
  const clsid = oleRootClsid(b);
  if (!clsid) return false;
  const msi = clsid[0]! >= 0x82 && clsid[0]! <= 0x86 && clsid[1] === 0x10 && clsid[2] === 0x0c && clsid[3] === 0x00
    && clsid.subarray(4).equals(MSI_CLSID_TAIL);
  if (msi) return false;
  return streams.some((stream) => b.includes(Buffer.from(stream, "utf16le")));
};

/** Chữ: UTF-8 hợp lệ, không có byte NUL, không mở đầu như file chạy được (MZ, ELF, `#!`). */
export function isPlainText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  if (ascii(bytes, 0, 2) === "MZ" || ascii(bytes, 0, 2) === "#!" || ascii(bytes, 0, 4) === "\x7fELF") return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export const FILE_RULES: Readonly<Record<MediaType, Rule>> = {
  "image/jpeg": { kind: "image", exts: ["jpg", "jpeg"], matches: isJpeg },
  "image/png": { kind: "image", exts: ["png"], matches: isPng },
  "image/webp": { kind: "image", exts: ["webp"], matches: isWebp },
  "image/gif": { kind: "image", exts: ["gif"], matches: isGif },
  "application/pdf": { kind: "file", exts: ["pdf"], matches: isPdf },
  "application/msword": { kind: "file", exts: ["doc"], matches: isOleOffice("WordDocument") },
  "application/vnd.ms-excel": { kind: "file", exts: ["xls"], matches: isOleOffice("Workbook", "Book") },
  "application/vnd.ms-powerpoint": { kind: "file", exts: ["ppt"], matches: isOleOffice("PowerPoint Document") },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { kind: "file", exts: ["docx"], matches: isOoxml("word/") },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { kind: "file", exts: ["xlsx"], matches: isOoxml("xl/") },
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": { kind: "file", exts: ["pptx"], matches: isOoxml("ppt/") },
  "text/plain": { kind: "file", exts: ["txt"], matches: isPlainText },
  "text/csv": { kind: "file", exts: ["csv"], matches: isPlainText },
  "application/zip": { kind: "file", exts: ["zip"], matches: isSafeZip },
};

export const MEDIA_TYPES = Object.keys(FILE_RULES) as MediaType[];

/** `image/jpeg; charset=x` ⇒ `image/jpeg`; loại ngoài danh sách ⇒ null. */
export function normalizeMediaType(value: string): MediaType | null {
  const base = value.split(";")[0]!.trim().toLowerCase();
  return (MEDIA_TYPES as readonly string[]).includes(base) ? base as MediaType : null;
}

/** Đuôi file viết thường (không có dấu chấm), null nếu không có đuôi. */
export function extensionOf(filename: string): string | null {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(filename);
  return match ? match[1]!.toLowerCase() : null;
}

export const MAX_FILENAME = 200;
// Ký tự điều khiển C0, DEL và C1; ký tự đổi chiều chữ (làm tên hiện lừa, kiểu "anh\u202Efdp.exe"); cộng `/` `\` (không cho đường dẫn).
// eslint-disable-next-line no-control-regex
const BAD_FILENAME = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\]/;

/** Tên file hợp lệ: 1–200 ký tự (sau khi bỏ khoảng trắng đầu cuối), không `/`, `\`, ký tự điều khiển, không chỉ là dấu chấm. */
export function validFilename(filename: string): boolean {
  const length = [...filename].length;
  return length >= 1 && length <= MAX_FILENAME && filename.trim() === filename && !BAD_FILENAME.test(filename) && !/^\.+$/.test(filename);
}

export type Dimensions = Readonly<{ width: number; height: number }>;

const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegSize(b: Buffer): Dimensions | null {
  let offset = 2;
  while (offset + 4 <= b.length) {
    if (b[offset] !== 0xff) return null;
    let marker = b[offset + 1]!;
    // Byte đệm 0xFF trước marker.
    while (marker === 0xff && offset + 2 < b.length) {
      offset += 1;
      marker = b[offset + 1]!;
    }
    // Marker đứng một mình (không có độ dài): TEM, RSTn.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // hết ảnh / bắt đầu dữ liệu mà chưa thấy SOF
    if (offset + 4 > b.length) return null;
    const length = b.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (SOF_MARKERS.has(marker)) {
      if (offset + 9 > b.length) return null;
      return { height: b.readUInt16BE(offset + 5), width: b.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

function pngSize(b: Buffer): Dimensions | null {
  if (b.length < 24 || ascii(b, 12, 16) !== "IHDR") return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function gifSize(b: Buffer): Dimensions | null {
  if (b.length < 10) return null;
  return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
}

function webpSize(b: Buffer): Dimensions | null {
  if (b.length < 30) return null;
  const chunk = ascii(b, 12, 16);
  if (chunk === "VP8 ") {
    // Khung key frame: 3 byte tag, rồi mã bắt đầu 9d 01 2a, rồi width/height 14 bit.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    if (b[20] !== 0x2f) return null;
    const b0 = b[21]!, b1 = b[22]!, b2 = b[23]!, b3 = b[24]!;
    return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
  }
  if (chunk === "VP8X") {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  }
  return null;
}

/** Cỡ ảnh đọc từ header; null khi không đọc được hoặc cỡ bằng 0. */
export function imageDimensions(mediaType: MediaType, bytes: Buffer): Dimensions | null {
  const read = { "image/jpeg": jpegSize, "image/png": pngSize, "image/gif": gifSize, "image/webp": webpSize }[mediaType as string];
  const size = read?.(bytes) ?? null;
  return size && size.width > 0 && size.height > 0 ? size : null;
}

/** Loại thật theo byte đầu, cho file tải từ CDN khi content-type chung chung. Không đoán chữ (txt/csv) và Office. */
export function sniffMediaType(bytes: Buffer): MediaType | null {
  if (isPdf(bytes)) return "application/pdf";
  if (isJpeg(bytes)) return "image/jpeg";
  if (isPng(bytes)) return "image/png";
  if (isGif(bytes)) return "image/gif";
  if (isWebp(bytes)) return "image/webp";
  if (isZip(bytes)) return "application/zip";
  return null;
}

export type CheckedFile = Readonly<{ kind: FileKind; mediaType: MediaType; width: number | null; height: number | null }>;

export class FileTypeError extends Error {
  override readonly name = "FileTypeError";
}

/**
 * Kiểm một file app gửi lên: `media_type` thuộc danh sách, đuôi khớp loại, byte đầu khớp loại, ảnh đọc được cỡ.
 * Sai bất kỳ điều nào ⇒ FileTypeError (API trả 415). Thông báo không chứa tên file hay nội dung.
 */
export function checkFile(filename: string, declaredMediaType: string, bytes: Buffer): CheckedFile {
  const mediaType = normalizeMediaType(declaredMediaType);
  if (!mediaType) throw new FileTypeError("media_type is not an accepted type");
  const rule = FILE_RULES[mediaType];
  const ext = extensionOf(filename);
  if (!ext || !rule.exts.includes(ext)) throw new FileTypeError("the file extension does not match media_type");
  if (!rule.matches(bytes)) throw new FileTypeError("the file content does not match media_type");
  if (rule.kind === "file") return { kind: "file", mediaType, width: null, height: null };
  const size = imageDimensions(mediaType, bytes);
  if (!size) throw new FileTypeError("could not read the image size");
  return { kind: "image", mediaType, width: size.width, height: size.height };
}

/** Đuôi chuẩn cho một loại (đặt tên khi tải file không có tên). */
export const extensionFor = (mediaType: MediaType): string => FILE_RULES[mediaType].exts[0]!;

// ---------------------------------------------------------------------------------------------------------------------
// Gửi mọi loại file (spec 2026-12-21 §2.2). Loại trong FILE_RULES (và mọi đuôi của chúng) vẫn kiểm chặt như trên.
// Đuôi khác: nhận, trừ danh sách cấm (file chạy được, gói cài đặt, script) và trừ khi byte đầu là file chạy được,
// zip có mục chạy được, hay bộ cài Windows (OLE mang CLSID của msi). Người duyệt thấy tên và cỡ trước khi bấm gửi.

/** Đuôi không bao giờ gửi, dù nội dung là gì. */
export const BLOCKED_EXTS: ReadonlySet<string> = new Set([
  "exe", "msi", "msp", "mst", "scr", "com", "pif", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "mjs", "cjs", "wsf", "wsh",
  "hta", "jar", "jnlp", "apk", "aab", "xapk", "ipa", "dmg", "pkg", "mpkg", "sh", "bash", "zsh", "command", "py", "pyw", "pl", "rb",
  "lnk", "dll", "sys", "cpl", "reg", "chm", "gadget", "appx", "appxbundle", "msix", "msixbundle", "deb", "rpm", "run", "elf", "so",
  "dylib", "app", "workflow", "scpt", "applescript", "inf", "url", "desktop", "html", "htm", "svg", "xhtml", "mht", "mhtml",
  // Ổ đĩa ảo: mở ra là thấy chương trình, Windows tự gắn khi bấm đúp.
  "iso", "img", "vhd", "vhdx",
  // Office có macro.
  "docm", "dotm", "xlsm", "xltm", "xlam", "pptm", "potm", "ppam", "ppsm", "sldm",
  // Chạy hay kích hoạt được theo cách khác.
  "xll", "ps1xml", "psc1", "scf", "wsc", "ws", "war", "class", "ocx", "drv", "swf", "php", "jsp", "asp", "aspx", "cgi", "xsl", "xslt",
  "webloc", "settingcontent-ms", "library-ms", "search-ms",
]);

/** Byte đầu của file chạy được: PE (MZ), ELF, Mach-O (32/64, hai chiều byte, fat), script (`#!`). */
export function looksExecutable(head: Buffer): boolean {
  if (head.length >= 2 && (ascii(head, 0, 2) === "MZ" || ascii(head, 0, 2) === "#!")) return true;
  if (head.length >= 4) {
    if (ascii(head, 0, 4) === "\x7fELF") return true;
    const magic = head.readUInt32BE(0);
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(magic)) return true;
  }
  return false;
}

/** OLE mang CLSID gốc của bộ cài Windows (msi, msp, mst). */
function isMsi(b: Buffer): boolean {
  if (!isOle(b)) return false;
  const clsid = oleRootClsid(b);
  return clsid !== null && clsid[0]! >= 0x82 && clsid[0]! <= 0x86 && clsid[1] === 0x10 && clsid[2] === 0x0c && clsid[3] === 0x00
    && clsid.subarray(4).equals(MSI_CLSID_TAIL);
}

const MEDIA_TOKEN = /^[a-z0-9!#$&^_.+-]{1,100}\/[a-z0-9!#$&^_.+-]{1,100}$/;

/**
 * Cần cả file mới kiểm được không: zip (thư mục trung tâm ở cuối), OLE (bảng thư mục có thể ở xa), chữ (UTF-8 cả file).
 * Còn lại mấy byte đầu là đủ, khỏi đọc cả file 100 MB vào RAM.
 */
export function needsWholeFile(filename: string, head: Buffer): boolean {
  const ext = extensionOf(filename);
  return isZip(head) || isOle(head) || ext === "txt" || ext === "csv";
}

// Box `ftyp` ở đầu file MP4: byte 4–8 là chữ `ftyp`, 8–12 là nhãn loại. Không nhận QuickTime (`qt  `), ảnh HEIC, 3GP.
const mp4Brand = (b: Buffer): string | null => b.length >= 16 && ascii(b, 4, 8) === "ftyp" ? ascii(b, 8, 12) : null;
const isM4a = (b: Buffer): boolean => /^(M4A |M4B |mp4[12]|iso[m2-9]|dash)$/.test(mp4Brand(b) ?? "");
const isMp4Video = (b: Buffer): boolean => /^(M4V |mp4[12]|iso[m2-9]|dash|avc1|MSNV)$/.test(mp4Brand(b) ?? "");
/** AAC dạng ADTS: 12 bit đồng bộ rồi hai bit layer bằng 0 (mp3 có layer khác 0). */
const isAdts = (b: Buffer): boolean => b.length >= 7 && b[0] === 0xff && (b[1]! & 0xf6) === 0xf0;

/**
 * Kiểm file của nháp tin thoại hay video (spec 2026-12-29), theo đuôi và byte đầu, bất kể app khai loại gì.
 * `voice`: m4a, aac. `video`: mp4, hoặc jpg/png làm bìa. Khác ⇒ FileTypeError.
 */
export function checkMediaUpload(draftKind: "voice" | "video", filename: string, bytes: Buffer, zalo: ZaloFileRules | null = null): CheckedUpload {
  const ext = extensionOf(filename);
  if (ext && zalo?.restrictedExts.includes(ext)) throw new FileTypeError(`Zalo does not allow .${ext} files`);
  const accept = (mediaType: string, matches: boolean): CheckedUpload => {
    if (!matches) throw new FileTypeError("the file content does not match the file extension");
    return { kind: "file", mediaType, width: null, height: null };
  };
  if (draftKind === "voice") {
    if (ext === "m4a") return accept("audio/mp4", isM4a(bytes));
    if (ext === "aac") return accept("audio/aac", isAdts(bytes));
    throw new FileTypeError("a voice draft takes one .m4a or .aac file");
  }
  if (ext === "mp4") return accept("video/mp4", isMp4Video(bytes));
  if (ext === "jpg" || ext === "jpeg") return checkFile(filename, "image/jpeg", bytes);
  if (ext === "png") return checkFile(filename, "image/png", bytes);
  throw new FileTypeError("a video draft takes one .mp4 file and one .jpg or .png cover");
}

/** Kết quả kiểm một file gửi lên. `mediaType` là loại đã biết, hay loại app khai (đúng dạng), không thì octet-stream. */
export type CheckedUpload = Readonly<{ kind: FileKind; mediaType: string; width: number | null; height: number | null }>;

/** Luật Zalo đọc từ cấu hình phiên đăng nhập (src/zalo/client.ts); null khi chưa có phiên. */
export type ZaloFileRules = Readonly<{ restrictedExts: readonly string[]; maxFileBytes: number | null }>;

/** Loại trong FILE_RULES mà đuôi này thuộc về (vd `jpeg` ⇒ image/jpeg), null nếu đuôi lạ. */
function ruleForExt(ext: string): MediaType | null {
  return MEDIA_TYPES.find((type) => FILE_RULES[type].exts.includes(ext)) ?? null;
}

/**
 * Kiểm một file gửi lên (mọi đuôi). `bytes` là toàn bộ file: zip cần đọc thư mục trung tâm ở cuối file.
 * - Đuôi thuộc FILE_RULES (ảnh, pdf, Office, txt, csv, zip): kiểm chặt như checkFile, theo loại của đuôi.
 * - Đuôi khác: không thuộc BLOCKED_EXTS, không thuộc danh sách cấm của Zalo, byte không phải file chạy được,
 *   zip thì không có mục chạy được, không phải bộ cài Windows.
 * Sai ⇒ FileTypeError (API trả 415). Thông báo không chứa tên file hay nội dung.
 */
export function checkUpload(filename: string, declaredMediaType: string, bytes: Buffer, zalo: ZaloFileRules | null = null): CheckedUpload {
  const ext = extensionOf(filename);
  if (!ext) throw new FileTypeError("the file name needs an extension");
  if (BLOCKED_EXTS.has(ext)) throw new FileTypeError(`.${ext} files cannot be sent`);
  if (zalo?.restrictedExts.includes(ext)) throw new FileTypeError(`Zalo does not allow .${ext} files`);
  const known = ruleForExt(ext);
  if (known) {
    const declared = normalizeMediaType(declaredMediaType);
    // App khai loại khác (vd octet-stream cho .pdf): kiểm theo loại của đuôi.
    return checkFile(filename, declared && FILE_RULES[declared].exts.includes(ext) ? declared : known, bytes);
  }
  if (looksExecutable(bytes)) throw new FileTypeError("the file content is a program");
  if (isZip(bytes) && !isSafeZip(bytes)) throw new FileTypeError("the archive contains programs or cannot be read");
  if (isMsi(bytes)) throw new FileTypeError("the file content is an installer");
  const declared = declaredMediaType.split(";")[0]!.trim().toLowerCase();
  const mediaType = MEDIA_TOKEN.test(declared) ? declared : "application/octet-stream";
  return { kind: "file", mediaType, width: null, height: null };
}
