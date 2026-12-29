// Byte mẫu nhỏ nhất cho từng loại file (chỉ phần header mà gateway đọc), dùng cho test tệp kèm và tải file.

export function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "latin1");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8; // bit depth
  ihdr[17] = 6; // RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.alloc(16)]);
}

/** JPEG có một đoạn APP0 (JFIF) trước SOF0, để parser phải nhảy qua đoạn. */
export function jpeg(width: number, height: number, sof = 0xc0): Buffer {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const frame = Buffer.alloc(19);
  frame[0] = 0xff;
  frame[1] = sof;
  frame.writeUInt16BE(17, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  frame[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, frame, Buffer.from([0xff, 0xd9])]);
}

export function gif(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.write("GIF89a", 0, "latin1");
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  return Buffer.concat([header, Buffer.from([0x3b])]);
}

const riff = (chunk: Buffer): Buffer => {
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(4 + chunk.length, 4);
  head.write("WEBP", 8, "latin1");
  return Buffer.concat([head, chunk]);
};

/** WebP đơn giản (lossy, VP8 ). */
export function webpLossy(width: number, height: number): Buffer {
  const chunk = Buffer.alloc(30);
  chunk.write("VP8 ", 0, "latin1");
  chunk.writeUInt32LE(22, 4);
  chunk[11] = 0x9d; chunk[12] = 0x01; chunk[13] = 0x2a;
  chunk.writeUInt16LE(width, 14);
  chunk.writeUInt16LE(height, 16);
  return riff(chunk);
}

/** WebP lossless (VP8L): width-1 14 bit, height-1 14 bit, đóng gói theo bit. */
export function webpLossless(width: number, height: number): Buffer {
  const chunk = Buffer.alloc(22);
  chunk.write("VP8L", 0, "latin1");
  chunk.writeUInt32LE(14, 4);
  chunk[8] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  chunk.writeUInt32LE(bits >>> 0, 9);
  return riff(chunk);
}

/** WebP mở rộng (VP8X): width-1, height-1 mỗi cái 24 bit. */
export function webpExtended(width: number, height: number): Buffer {
  const chunk = Buffer.alloc(22);
  chunk.write("VP8X", 0, "latin1");
  chunk.writeUInt32LE(10, 4);
  chunk.writeUIntLE(width - 1, 12, 3);
  chunk.writeUIntLE(height - 1, 15, 3);
  return riff(chunk);
}

export const pdf = (): Buffer => Buffer.from("%PDF-1.7\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n", "latin1");

/**
 * File OLE (Compound File) tối giản: header 512 byte (sector 512), sector 0 là thư mục có Root Entry (kèm CLSID) và một luồng tên `stream`.
 * Mặc định là file Word cũ. `MSI_CLSID` cho bộ cài Windows.
 */
export const WORD_CLSID = Buffer.from([0x06, 0x09, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46]);
export const MSI_CLSID = Buffer.from([0x84, 0x10, 0x0c, 0x00, 0x00, 0x00, 0x00, 0x00, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46]);
export function ole(stream = "WordDocument", clsid: Buffer = WORD_CLSID): Buffer {
  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(9, 0x1e); // sector 512 byte
  header.writeUInt32LE(0, 0x30); // thư mục ở sector 0
  const directory = Buffer.alloc(512);
  const entry = (offset: number, name: string, type: number, id?: Buffer) => {
    const encoded = Buffer.from(`${name}\0`, "utf16le");
    encoded.copy(directory, offset);
    directory.writeUInt16LE(encoded.length, offset + 0x40);
    directory[offset + 0x42] = type;
    id?.copy(directory, offset + 0x50);
  };
  entry(0, "Root Entry", 5, clsid);
  entry(128, stream, 2);
  return Buffer.concat([header, directory]);
}

/** Zip hợp lệ (không nén, mục rỗng) với các tên mục cho trước: header từng mục, thư mục trung tâm, bản ghi kết thúc. */
export function zip(...entries: string[]): Buffer {
  return zipWith(entries);
}

/** Như `zip`, kèm phần chú thích ở cuối (có thể chứa byte tuỳ ý). */
export function zipWith(entries: readonly string[], comment: Buffer = Buffer.alloc(0)): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name);
    centrals.push(central, name);
    offset += local.length + name.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...locals, directory, end, comment]);
}

export const docx = (): Buffer => zip("[Content_Types].xml", "word/document.xml");
export const xlsx = (): Buffer => zip("[Content_Types].xml", "xl/workbook.xml");
export const pptx = (): Buffer => zip("[Content_Types].xml", "ppt/presentation.xml");

/** File chạy được của Windows (MZ … PE). */
export const exe = (): Buffer => Buffer.concat([Buffer.from("MZ", "latin1"), Buffer.alloc(62), Buffer.from("PE\0\0", "latin1")]);

/** Đầu file MP4 (mp4, m4a, mov): box `ftyp` với nhãn loại `brand`, rồi một box rỗng. */
export function mp4(brand: string): Buffer {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write("ftyp", 4, "latin1");
  ftyp.write(brand, 8, "latin1");
  ftyp.writeUInt32BE(8, 16);
  ftyp.write("free", 20, "latin1");
  return ftyp;
}

/** Một khung AAC dạng ADTS. */
export const aac = (): Buffer => Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x7f, 0xfc, 0x00]);
