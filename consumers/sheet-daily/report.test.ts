import { describe, expect, it } from "vitest";
import type { GatewayMessage, GatewayThread } from "../lib/gateway.js";
import { formatDateTimeVN, formatDayVN, mergeThreads, truncateCodePoints } from "../lib/format.js";
import { buildRows, buildStats, buildSummaryPrompt, FLAG_NO_MESSAGE, FLAG_SILENT, HEADER, messageText, SUMMARY_FAILED } from "./report.js";
import { TEST_SHEET } from "../testing/profile.js";

const thread = (id: string, name: string | null, tags: string[], last: string | null = null): GatewayThread =>
  ({ id, type: "group", name, tags, member_count: 3, last_message_at: last });

let seq = 1;
const msg = (threadId: string, ts: string, over: Partial<GatewayMessage> = {}): GatewayMessage => ({
  msg_id: String(seq++),
  thread_id: threadId,
  sender_uid: "u1",
  sender_name: "An",
  ts,
  type: "webchat",
  text: "xin chào",
  recalled_at: null,
  ...over,
});

const NOW = new Date("2026-12-10T00:30:00.000Z"); // 07:30 VN

describe("date formatting (Asia/Ho_Chi_Minh)", () => {
  it("rolls over to the next VN day after 17:00 UTC", () => {
    expect(formatDayVN(new Date("2026-12-09T16:59:00Z"))).toBe("09/12/2026");
    expect(formatDayVN(new Date("2026-12-09T17:00:00Z"))).toBe("10/12/2026");
    expect(formatDateTimeVN(new Date("2026-12-09T17:05:00Z"))).toBe("10/12/2026 00:05");
    expect(formatDateTimeVN(new Date("2026-12-31T17:00:00Z"))).toBe("01/01/2027 00:00");
    expect(formatDateTimeVN(new Date("2026-12-10T06:45:00Z"))).toBe("10/12/2026 13:45");
  });
});

describe("truncateCodePoints", () => {
  it("never splits an emoji or a combined accent", () => {
    const family = "👨‍👩‍👧"; // 5 code point
    expect(truncateCodePoints("a".repeat(198) + family, 200)).toBe("a".repeat(198));
    expect(truncateCodePoints("a".repeat(199) + "😀b", 200)).toBe("a".repeat(199) + "😀");
    const decomposed = "e\u0302\u0301"; // ế dạng NFD ⇒ 1 code point sau NFC
    expect(truncateCodePoints("a".repeat(199) + decomposed + "x", 200)).toBe("a".repeat(199) + "ế");
    expect([...truncateCodePoints("😀".repeat(300), 200)]).toHaveLength(200);
  });
});

describe("messageText", () => {
  it("labels messages without text by type, and recalled ones", () => {
    expect(messageText(msg("t", NOW.toISOString(), { type: "chat.photo", text: null }))).toBe("[ảnh]");
    expect(messageText(msg("t", NOW.toISOString(), { type: "share.file", text: "" }))).toBe("[tệp]");
    expect(messageText(msg("t", NOW.toISOString(), { type: "chat.sticker", text: null }))).toBe("[sticker]");
    expect(messageText(msg("t", NOW.toISOString(), { type: "chat.voice", text: null }))).toBe("[loại khác]");
    expect(messageText(msg("t", NOW.toISOString(), { type: null, text: "  " }))).toBe("[loại khác]");
    expect(messageText(msg("t", NOW.toISOString(), { recalled_at: NOW.toISOString(), text: "bí mật" }))).toBe("[đã thu hồi]");
    expect(messageText(msg("t", NOW.toISOString(), { type: "chat.photo", text: "ảnh hoá đơn" }))).toBe("ảnh hoá đơn");
  });
});

describe("buildRows", () => {
  it("has the approved 11 columns", () => {
    expect(HEADER).toHaveLength(11);
    expect(HEADER[9]).toBe("IM > 7 NGÀY");
  });

  it("gives a thread with both tags one row listing both tags", () => {
    const both = thread("g1", "Bếp Kế toán", ["bep", "bep-noibo", "khac"]);
    const threads = mergeThreads([[both], [both]]);
    const recent = [msg("g1", "2026-12-09T10:00:00Z")];
    const rows = buildRows(buildStats(threads, recent, new Map(), NOW, TEST_SHEET.tags), new Map([["g1", "Tóm tắt."]]), NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.[1]).toBe("bep, bep-noibo");
  });

  it("fills every column for an active group", () => {
    const recent = [
      msg("g1", "2026-12-09T03:00:00Z", { sender_uid: "u2", sender_name: "Bình" }),
      msg("g1", "2026-12-09T04:00:00Z", { sender_uid: "u1", sender_name: "An" }),
      msg("g1", "2026-12-09T17:10:00Z", { sender_uid: "u1", sender_name: "An", text: "=1+1 chào\nbạn" }),
    ];
    const rows = buildRows(buildStats([thread("g1", "Bếp A", ["bep"])], recent, new Map(), NOW, TEST_SHEET.tags), new Map([["g1", "Hai bên chốt lịch."]]), NOW);
    expect(rows[0]).toEqual([
      "10/12/2026", "bep", "Bếp A", 3, "An (2), Bình (1)", "10/12/2026 00:10", "An", "=1+1 chào bạn", 0, "", "Hai bên chốt lịch.",
    ]);
  });

  it("marks never-messaged and long-silent groups, and leaves summary empty without new messages", () => {
    const silent8 = thread("g2", "Im 8", ["bep"]);
    const silent7 = thread("g3", "Im 7", ["bep"]);
    const never = thread("g4", null, ["bep-noibo"]);
    const last = new Map<string, GatewayMessage | null>([
      ["g2", msg("g2", "2026-12-02T00:00:00Z", { type: "chat.sticker", text: null })],
      ["g3", msg("g3", "2026-12-02T12:00:00Z")],
      ["g4", null],
    ]);
    const rows = buildRows(buildStats([silent7, never, silent8], [], last, NOW, TEST_SHEET.tags), new Map(), NOW);
    const byName = Object.fromEntries(rows.map((row) => [row[2], row]));
    expect(byName["Im 8"]?.slice(5)).toEqual(["02/12/2026 07:00", "An", "[sticker]", 8, FLAG_SILENT, ""]);
    expect(byName["Im 7"]?.slice(8)).toEqual([7, "", ""]);
    expect(byName["(chưa có tên)"]?.slice(3)).toEqual([0, "", "", "", "", "", FLAG_NO_MESSAGE, ""]);
  });

  it("writes the failure marker when Claude failed", () => {
    const rows = buildRows(buildStats([thread("g1", "A", ["bep"])], [msg("g1", "2026-12-09T10:00:00Z")], new Map(), NOW, TEST_SHEET.tags), new Map([["g1", null]]), NOW);
    expect(rows[0]?.[10]).toBe(SUMMARY_FAILED);
  });

  it("sorts active groups by message count, then silent groups longest first", () => {
    const threads = [thread("a", "Ít", ["bep"]), thread("b", "Nhiều", ["bep"]), thread("c", "Im ngắn", ["bep"]), thread("d", "Im dài", ["bep"]), thread("e", "Chưa có", ["bep"])];
    const recent = [msg("a", "2026-12-09T10:00:00Z"), msg("b", "2026-12-09T10:00:00Z"), msg("b", "2026-12-09T11:00:00Z")];
    const last = new Map<string, GatewayMessage | null>([
      ["c", msg("c", "2026-12-08T00:00:00Z")],
      ["d", msg("d", "2026-11-01T00:00:00Z")],
      ["e", null],
    ]);
    const rows = buildRows(buildStats(threads, recent, last, NOW, TEST_SHEET.tags), new Map(), NOW);
    expect(rows.map((row) => row[2])).toEqual(["Nhiều", "Ít", "Chưa có", "Im dài", "Im ngắn"]);
  });

  it("ignores messages older than 24h for the count but keeps the last one", () => {
    const old = msg("g1", "2026-12-08T23:00:00Z");
    const rows = buildRows(buildStats([thread("g1", "A", ["bep"])], [old], new Map([["g1", old]]), NOW, TEST_SHEET.tags), new Map(), NOW);
    expect(rows[0]?.[3]).toBe(0);
    expect(rows[0]?.[8]).toBe(1);
  });
});

describe("buildSummaryPrompt", () => {
  it("uses only the group's last 150 messages as 'HH:mm Tên: text'", () => {
    const recent = Array.from({ length: 160 }, (_, i) => msg("g1", new Date(Date.parse("2026-12-09T01:00:00Z") + i * 60_000).toISOString(), { text: `tin ${i}` }));
    const [stats] = buildStats([thread("g1", "Bếp A", ["bep"])], [...recent, msg("g2", "2026-12-09T05:00:00Z", { text: "group khác" })], new Map(), NOW, TEST_SHEET.tags);
    const prompt = buildSummaryPrompt(stats!);
    const lines = prompt.split("\n").filter((line) => /^\d\d:\d\d /.test(line));
    expect(lines).toHaveLength(150);
    expect(lines[0]).toBe("08:10 An: tin 10");
    expect(prompt).not.toContain("group khác");
    expect(prompt).toContain("tiếng Việt");
  });
});
