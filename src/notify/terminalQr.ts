// Mã QR đăng nhập hiện ngay trên màn hình (`login:qr --terminal`): cài được mà không cần bot Telegram.
// Zalo chỉ đưa ảnh PNG, nên phải đọc điểm ảnh rồi vẽ lại bằng ký tự. Ảnh không ghi ra đĩa, không vào log.
import { inflateSync } from "node:zlib";
import type { AlertKind, QrNotifier } from "./index.js";

type Bitmap = Readonly<{ width: number; height: number; dark: (x: number, y: number) => boolean }>;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_SIDE = 4096;
/** Số kênh theo kiểu màu PNG: xám, RGB, bảng màu, xám + alpha, RGBA. */
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Đọc PNG không xen dòng, 1 đến 8 bit mỗi kênh. null: dạng khác hoặc hỏng. */
export function readPng(png: Buffer): Bitmap | null {
  if (!png.subarray(0, 8).equals(SIGNATURE)) return null;
  let header: Buffer | undefined;
  let palette: Buffer | undefined;
  const data: Buffer[] = [];
  for (let at = 8; at + 12 <= png.length;) {
    const length = png.readUInt32BE(at);
    const body = png.subarray(at + 8, at + 8 + length);
    if (body.length !== length) return null;
    const type = png.toString("latin1", at + 4, at + 8);
    if (type === "IHDR") header = body;
    else if (type === "PLTE") palette = body;
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    at += length + 12;
  }
  if (!header || header.length !== 13) return null;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const depth = header[8]!;
  const color = header[9]!;
  const channels = CHANNELS[color];
  if (!channels || ![1, 2, 4, 8].includes(depth) || (depth < 8 && channels > 1) || header[12] !== 0 || (color === 3 && !palette)) return null;
  if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) return null;

  const stride = Math.ceil((width * channels * depth) / 8);
  let raw: Buffer;
  try { raw = inflateSync(Buffer.concat(data), { maxOutputLength: (stride + 1) * height }); } catch { return null; }
  if (raw.length !== (stride + 1) * height) return null;
  const step = Math.max(1, (channels * depth) >> 3);
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    if (filter > 4) return null;
    for (let i = 0; i < stride; i += 1) {
      const left = i >= step ? pixels[y * stride + i - step]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + i]! : 0;
      const corner = y > 0 && i >= step ? pixels[(y - 1) * stride + i - step]! : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - corner)];
        guess = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      pixels[y * stride + i] = (raw[y * (stride + 1) + 1 + i]! + guess) & 0xff;
    }
  }

  const top = (1 << depth) - 1;
  const light = (x: number, y: number): number => {
    if (depth < 8) {
      const value = (pixels[y * stride + ((x * depth) >> 3)]! >> (8 - depth - ((x * depth) & 7))) & top;
      if (color === 0) return (value * 255) / top;
      return average(palette!, value * 3, 3);
    }
    const at = y * stride + x * channels;
    if (color === 3) return average(palette!, pixels[at]! * 3, 3);
    const value = average(pixels, at, color === 2 || color === 6 ? 3 : 1);
    // Trong suốt thì coi như nằm trên nền trắng.
    const alpha = color === 4 || color === 6 ? pixels[at + channels - 1]! / 255 : 1;
    return value * alpha + 255 * (1 - alpha);
  };
  return { width, height, dark: (x, y) => light(x, y) < 128 };
}

const average = (bytes: Buffer, at: number, count: number): number => {
  let sum = 0;
  for (let i = 0; i < count; i += 1) sum += bytes[at + i] ?? 255;
  return sum / count;
};

/** Ảnh QR thành lưới ô. Góc trên trái của mọi mã QR là một cạnh đen dài đúng 7 ô, từ đó suy ra cỡ ô. null: không ra lưới hợp lệ. */
export function qrModules(image: Bitmap): boolean[][] | null {
  const { width, height, dark } = image;
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (!dark(x, y)) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  if (right < 0) return null;
  let run = 0;
  while (left + run <= right && dark(left + run, top)) run += 1;
  const side = right - left + 1;
  const count = Math.round(side / (run / 7));
  // Mã QR chuẩn: 21, 25, 29… tới 177 ô, và vuông.
  if (count < 21 || count > 177 || (count - 17) % 4 !== 0 || Math.abs(bottom - top + 1 - side) > side / count) return null;
  const cell = side / count;
  return Array.from({ length: count }, (_, row) => Array.from({ length: count }, (_, column) =>
    dark(Math.floor(left + (column + 0.5) * cell), Math.floor(top + (row + 0.5) * cell))));
}

/** Mỗi ký tự là hai ô chồng nhau, ép màu đen trên trắng để nền terminal tối hay sáng đều quét được. */
export function drawModules(modules: boolean[][]): string {
  const quiet = 2;
  const size = modules.length + quiet * 2;
  const at = (row: number, column: number): boolean => modules[row - quiet]?.[column - quiet] ?? false;
  const lines: string[] = [];
  for (let row = 0; row < size; row += 2) {
    let line = "";
    for (let column = 0; column < size; column += 1) {
      const upper = at(row, column);
      const lower = at(row + 1, column);
      line += upper && lower ? "█" : upper ? "▀" : lower ? "▄" : " ";
    }
    lines.push(`\u001b[30;107m${line}\u001b[0m`);
  }
  return lines.join("\n");
}

const TEXT: Partial<Record<AlertKind, string>> = {
  qr_scanned: "Đã quét. Bấm xác nhận trên điện thoại.",
  qr_expired: "Mã hết hạn nhiều lần, đã dừng. Chạy lại lệnh để lấy mã mới.",
  qr_declined: "Điện thoại đã từ chối đăng nhập, đã dừng.",
  qr_failed: "Đăng nhập không thành công. Đợi một phút rồi chạy lại.",
};

export class TerminalQrNotifier implements QrNotifier {
  readonly deliversQr = true;
  constructor(private readonly print: (line: string) => void) {}

  async alert(kind: AlertKind): Promise<void> {
    const text = TEXT[kind];
    if (text) this.print(text);
  }

  async sendQr(image: Buffer, caption: string): Promise<void> {
    const bitmap = readPng(image);
    const modules = bitmap ? qrModules(bitmap) : null;
    if (modules) {
      this.print(`${drawModules(modules)}\n${caption}. Mã mới sẽ tự hiện khi mã này hết hạn.`);
      return;
    }
    this.print(`Không vẽ được mã QR trên màn hình này. Chép cả dòng dưới, dán vào thanh địa chỉ trình duyệt để xem ảnh rồi quét:\ndata:image/png;base64,${image.toString("base64")}`);
  }
}
