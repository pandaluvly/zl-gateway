import { describe, expect, it } from "vitest";
import { AGE_BUCKETS_DAYS, bucketRange, collectSamples, emptySummary, kumaMessage, type SampleMessage } from "./sample.js";

const NOW = new Date("2026-12-17T20:10:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
let seq = 1;
const m = (tsMs: number, over: Partial<SampleMessage> = {}): SampleMessage => ({
  msg_id: String(seq++), ts: new Date(tsMs).toISOString(), type: "chat.photo", recalled_at: null, attachment: { href: `https://photo.zdn.vn/${seq}.jpg` }, ...over,
});

describe("bucketRange", () => {
  it("[now − (tuổi+1) ngày, now − tuổi ngày)", () => {
    expect(bucketRange(NOW, 1)).toEqual({ start: NOW.getTime() - 2 * DAY, end: NOW.getTime() - DAY });
    expect(bucketRange(NOW, 180)).toEqual({ start: NOW.getTime() - 181 * DAY, end: NOW.getTime() - 180 * DAY });
  });

  it("đúng danh sách mốc của spec", () => {
    expect(AGE_BUCKETS_DAYS).toEqual([1, 3, 7, 14, 21, 30, 45, 60, 90, 120, 180]);
  });
});

describe("collectSamples", () => {
  const range = bucketRange(NOW, 3);

  it("chỉ lấy ảnh/file có href hợp lệ trong khoảng, tối đa 5, bỏ trùng", () => {
    const inside = range.start + 1000;
    const page = [
      m(range.start - 1), // trước khoảng
      m(inside, { type: "webchat", attachment: null }),
      m(inside, { type: "chat.video.msg" }),
      m(inside, { recalled_at: "2026-12-14T00:00:00Z" }),
      m(inside, { attachment: { href: "https://evil.com/x.jpg" } }),
      m(inside), m(inside, { type: "share.file" }), m(inside), m(inside), m(inside), m(inside),
    ];
    const picked = new Map<string, string>();
    expect(collectSamples(page, range, picked)).toEqual({ passed: false });
    expect(picked.size).toBe(5);
    for (const href of picked.values()) expect(href).toMatch(/^https:\/\/photo\.zdn\.vn\//);
    collectSamples(page, range, picked);
    expect(picked.size).toBe(5);
  });

  it("gặp tin từ cuối khoảng trở đi ⇒ passed (khỏi đọc trang sau)", () => {
    const picked = new Map<string, string>();
    expect(collectSamples([m(range.start + 10), m(range.end)], range, picked)).toEqual({ passed: true });
    expect(picked.size).toBe(1);
  });
});

describe("summary", () => {
  it("đủ mốc, theo thứ tự; Kuma chỉ có số", () => {
    const summary = emptySummary();
    expect(Object.keys(summary)).toEqual(AGE_BUCKETS_DAYS.map(String));
    summary["1"] = { checked: 5, alive: 5 };
    summary["180"] = { checked: 2, alive: 0 };
    expect(kumaMessage(summary)).toBe("1d=5/5 3d=0/0 7d=0/0 14d=0/0 21d=0/0 30d=0/0 45d=0/0 60d=0/0 90d=0/0 120d=0/0 180d=0/2");
  });
});
