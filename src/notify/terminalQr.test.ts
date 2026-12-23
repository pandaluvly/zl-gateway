import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { drawModules, qrModules, readPng, TerminalQrNotifier } from "./terminalQr.js";

/** Lưới giống QR: ba ô vuông định vị ở góc, còn lại rải theo công thức. */
const grid = (count: number): boolean[][] => Array.from({ length: count }, (_, y) => Array.from({ length: count }, (_, x) => {
  for (const [cx, cy] of [[0, 0], [count - 7, 0], [0, count - 7]] as const) {
    const [dx, dy] = [x - cx, y - cy];
    if (dx >= -1 && dy >= -1 && dx <= 7 && dy <= 7) {
      if (dx < 0 || dy < 0 || dx > 6 || dy > 6) return false;
      return dx === 0 || dy === 0 || dx === 6 || dy === 6 || (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4);
    }
  }
  return (x * 7 + y * 13 + x * y) % 3 === 0;
}));

const chunk = (type: string, body: Buffer): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, Buffer.from(type, "latin1"), body, Buffer.alloc(4)]);
};
type Kind = "gray1" | "gray8" | "rgb" | "rgba" | "palette";
const COLOR: Record<Kind, [depth: number, color: number, channels: number]> = { gray1: [1, 0, 1], gray8: [8, 0, 1], rgb: [8, 2, 3], rgba: [8, 6, 4], palette: [8, 3, 1] };

const png = (modules: boolean[][], cell: number, kind: Kind, filter = 0): Buffer => {
  const margin = 3 * cell + 1;
  const size = modules.length * cell + margin * 2;
  const [depth, color, channels] = COLOR[kind];
  const stride = Math.ceil((size * channels * depth) / 8);
  const rows: Buffer[] = [];
  for (let y = 0; y < size; y += 1) {
    const row = Buffer.alloc(stride);
    for (let x = 0; x < size; x += 1) {
      const dark = modules[Math.floor((y - margin) / cell)]?.[Math.floor((x - margin) / cell)] ?? false;
      if (kind === "gray1") { if (!dark) row[x >> 3]! |= 0x80 >> (x & 7); }
      else if (kind === "palette") row[x] = dark ? 1 : 0;
      // rgba: nền trong suốt màu đen, phải tính là trắng.
      else if (kind === "rgba") row.set(dark ? [0, 0, 0, 255] : [0, 0, 0, 0], x * 4);
      else row.fill(dark ? 0 : 255, x * channels, (x + 1) * channels);
    }
    rows.push(row);
  }
  const step = Math.max(1, (channels * depth) >> 3);
  const body = Buffer.concat(rows.map((row, y) => {
    const out = Buffer.alloc(stride + 1);
    out[0] = filter;
    for (let i = 0; i < stride; i += 1) {
      const a = row[i - step] ?? 0, b = rows[y - 1]?.[i] ?? 0, c = i >= step ? rows[y - 1]?.[i - step] ?? 0 : 0;
      const p = a + b - c;
      const nearest = Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
      out[i + 1] = row[i]! - [0, a, b, (a + b) >> 1, nearest][filter]!;
    }
    return out;
  }));
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = depth;
  header[9] = color;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header),
    ...(kind === "palette" ? [chunk("PLTE", Buffer.from([255, 255, 255, 0, 0, 0]))] : []), chunk("IDAT", deflateSync(body)), chunk("IEND", Buffer.alloc(0))]);
};

describe("terminal QR", () => {
  it.each(["gray1", "gray8", "rgb", "rgba", "palette"] as const)("reads the modules back from a %s PNG, with every row filter", (kind) => {
    for (const filter of [0, 1, 2, 3, 4]) {
      for (const [count, cell] of [[21, 4], [33, 7], [41, 5]] as const) {
        const modules = grid(count);
        expect(qrModules(readPng(png(modules, cell, kind, filter))!), `${count} ${filter}`).toEqual(modules);
      }
    }
  });

  it("draws two modules per character with a quiet border", () => {
    const lines = drawModules(grid(21)).split("\n").map((line) => line.slice("\u001b[30;107m".length, -"\u001b[0m".length));
    expect(lines).toHaveLength(13);
    expect(new Set(lines.map((line) => line.length))).toEqual(new Set([25]));
    expect(lines[0]).toBe(" ".repeat(25));
    expect(lines[1]!.slice(0, 11)).toBe("  █▀▀▀▀▀█  ".slice(0, 11));
  });

  it("returns null for anything that is not a readable QR", () => {
    const good = png(grid(21), 4, "gray8");
    expect(readPng(Buffer.from("not a png"))).toBeNull();
    expect(readPng(good.subarray(0, 60))).toBeNull();
    const huge = Buffer.from(good);
    huge.writeUInt32BE(1_000_000, 16);
    expect(readPng(huge)).toBeNull();
    expect(qrModules({ width: 30, height: 30, dark: () => false })).toBeNull();
    expect(qrModules({ width: 30, height: 30, dark: () => true })).toBeNull();
  });

  it("falls back to a link the browser can open, and speaks only about the QR login", async () => {
    const printed: string[] = [];
    const notifier = new TerminalQrNotifier((line) => { printed.push(line); });
    await notifier.sendQr(png(grid(21), 4, "gray8"), "Quét đi");
    expect(printed[0]).toContain("█");
    expect(printed[0]).toContain("Quét đi");
    await notifier.sendQr(Buffer.from("???"), "Quét đi");
    expect(printed[1]).toContain(`data:image/png;base64,${Buffer.from("???").toString("base64")}`);
    await notifier.alert("qr_scanned");
    await notifier.alert("login_ok");
    expect(printed).toHaveLength(3);
  });
});
