import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_REPLY_STYLE, loadProfile, ownerWords, parseProfile, ProfileError, type Profile } from "./profile.js";
import { TEST_OWNER } from "../testing/profile.js";

const PROFILES = new URL("../profiles/", import.meta.url);
const readJson = (name: string): unknown => JSON.parse(readFileSync(new URL(`${name}.json`, PROFILES), "utf8"));

const HOA: Profile = {
  owner: { name: "Hoa", call: "chị", self: "em", alias: null },
  scope_tags: ["tiem-hoa"],
  digest_sections: [{ tag: "tiem-hoa", title: "Tiệm hoa", types: ["group", "user"] }],
  weekly_sections: [{ title: "Tiệm hoa", tags: ["tiem-hoa"] }],
  quote: null,
  alert: { from_hour: 7, to_hour: 23, wait_hours: 3 },
  reply_style: null,
  sheet_daily: null,
};

describe("profiles/*.json", () => {
  it("every file in the folder is a valid profile", () => {
    const names = readdirSync(fileURLToPath(PROFILES)).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5));
    expect(names).toContain("mau");
    for (const name of names) expect(() => parseProfile(readJson(name), name), name).not.toThrow();
  });

  it("mau.json is an empty template: no tags, no quote, no Sheet report, generic reply style", () => {
    const mau = parseProfile(readJson("mau"), "mau");
    expect(mau.scope_tags).toEqual([]);
    expect(mau.digest_sections).toEqual([]);
    expect(mau.weekly_sections).toEqual([]);
    expect(mau.quote).toBeNull();
    expect(mau.reply_style).toBeNull();
    expect(mau.sheet_daily).toBeNull();
    expect(mau.owner.alias).toBeNull();
  });
});

describe("loadProfile", () => {
  it("stops with a ProfileError when JOBS_PROFILE is unset or empty: no built-in owner", () => {
    for (const env of [{}, { JOBS_PROFILE: "" }, { JOBS_PROFILE: "  " }]) {
      expect(() => loadProfile(env)).toThrow(ProfileError);
      expect(() => loadProfile(env)).toThrow(/Chưa đặt JOBS_PROFILE/);
    }
  });

  it("reads a named file, and inline JSON when the value starts with {", () => {
    expect(loadProfile({ JOBS_PROFILE: "mau" }).quote).toBeNull();
    expect(loadProfile({ JOBS_PROFILE: JSON.stringify(HOA) })).toEqual(HOA);
  });

  it("fills owner.alias, quote.brief_note, sheet_daily and sheet_daily.summary with null when left out", () => {
    const { owner, ...rest } = HOA;
    const minimal = { ...rest, sheet_daily: undefined, owner: { name: owner.name, call: owner.call, self: owner.self }, quote: { tag: "tiem-hoa", company: "Tiệm Hoa", business: "chủ tiệm hoa" } };
    const parsed = loadProfile({ JOBS_PROFILE: JSON.stringify(minimal) });
    expect(parsed.owner.alias).toBeNull();
    expect(parsed.quote).toEqual({ tag: "tiem-hoa", company: "Tiệm Hoa", business: "chủ tiệm hoa", brief_note: null, keywords: null });
    expect(parsed.sheet_daily).toBeNull();
    const withSheet = loadProfile({ JOBS_PROFILE: JSON.stringify({ ...HOA, sheet_daily: { tags: ["tiem-hoa"], tab: "Zalo mỗi ngày" } }) });
    expect(withSheet.sheet_daily).toEqual({ tags: ["tiem-hoa"], tab: "Zalo mỗi ngày", summary: null });
  });

  it("finds the file in the next directory (bản build chạy trên máy dev)", () => {
    const empty = mkdtempSync(join(tmpdir(), "zg-profile-a-"));
    const other = mkdtempSync(join(tmpdir(), "zg-profile-b-"));
    writeFileSync(join(other, "hoa.json"), JSON.stringify(HOA));
    expect(loadProfile({ JOBS_PROFILE: "hoa" }, { dirs: [empty, other] })).toEqual(HOA);
  });

  it("stops with a clear ProfileError on every bad input, without echoing values", () => {
    const dir = mkdtempSync(join(tmpdir(), "zg-profile-c-"));
    writeFileSync(join(dir, "hong.json"), "{ not json");
    const cases: [Record<string, string>, RegExp][] = [
      [{ JOBS_PROFILE: "{ hỏng" }, /không phải JSON hợp lệ/],
      [{ JOBS_PROFILE: "../etc/passwd" }, /tên profile dạng/],
      [{ JOBS_PROFILE: "Mau" }, /tên profile dạng/],
      [{ JOBS_PROFILE: "khong-co" }, /không có file profiles\/khong-co\.json/],
      [{ JOBS_PROFILE: "hong" }, /hong không phải JSON hợp lệ/],
      [{ JOBS_PROFILE: JSON.stringify({ ...HOA, extra: true }) }, /sai dạng ở: \(gốc\)/],
      [{ JOBS_PROFILE: JSON.stringify({ ...HOA, owner: { ...HOA.owner, name: "[BÍ-MẬT]" } }) }, /sai dạng ở: owner\.name/],
      [{ JOBS_PROFILE: JSON.stringify({ ...HOA, scope_tags: ["Có Dấu"] }) }, /sai dạng ở: scope_tags\.0/],
      [{ JOBS_PROFILE: JSON.stringify({ ...HOA, digest_sections: [{ tag: "a", title: "A", types: [] }] }) }, /digest_sections\.0\.types/],
      [{ JOBS_PROFILE: JSON.stringify({ ...HOA, reply_style: undefined }) }, /reply_style/],
      [{ JOBS_PROFILE: JSON.stringify({ ...HOA, sheet_daily: { tags: [], tab: "A" } }) }, /sheet_daily\.tags/],
      [{ JOBS_PROFILE: JSON.stringify({ ...HOA, sheet_daily: { tags: ["a"], tab: "Hai\ndòng" } }) }, /sheet_daily\.tab/],
      [{ JOBS_PROFILE: JSON.stringify({ ...HOA, sheet_daily: { tags: ["a"], tab: "A", extra: 1 } }) }, /sheet_daily/],
    ];
    for (const [env, message] of cases) {
      let caught: unknown;
      try {
        loadProfile(env, { dirs: [dir] });
      } catch (error) {
        caught = error;
      }
      expect(caught, env.JOBS_PROFILE).toBeInstanceOf(ProfileError);
      expect((caught as Error).message).toMatch(message);
      expect((caught as Error).message).not.toContain("BÍ-MẬT");
    }
  });
});

describe("alert and quote.keywords", () => {
  const old: Record<string, unknown> = { ...HOA };
  delete old.alert;
  const quote = { tag: "tiem-hoa", company: "Tiệm", business: "chủ tiệm" };

  it("keeps the old behaviour for a profile written before these fields existed", () => {
    expect(parseProfile({ ...old, quote }, "x")).toMatchObject({ alert: { from_hour: 7, to_hour: 23, wait_hours: 3 }, quote: { keywords: null } });
    expect(parseProfile({ ...old, alert: { wait_hours: 1 } }, "x").alert).toEqual({ from_hour: 7, to_hour: 23, wait_hours: 1 });
  });

  it.each([{ from_hour: 22, to_hour: 6 }, { wait_hours: 0 }, { wait_hours: 1.5 }, { to_hour: 25 }, { gio: 1 }])("rejects %o", (alert) => {
    expect(() => parseProfile({ ...old, alert }, "x")).toThrow(/alert/);
  });

  it("rejects an empty keyword list", () => {
    expect(() => parseProfile({ ...old, quote: { ...quote, keywords: [] } }, "x")).toThrow(/quote\.keywords/);
  });
});

describe("ownerWords", () => {
  it("gives the label, the capitalised and upper-case forms", () => {
    expect(ownerWords(HOA.owner)).toEqual({ name: "Hoa", NAME: "HOA", label: "[Hoa]", call: "chị", Call: "Chị", CALL: "CHỊ", self: "em", Self: "Em", alias: null });
  });
});

describe("DEFAULT_REPLY_STYLE", () => {
  it("is polite, short, asks for no abbreviations and never promises price, date or account", () => {
    expect(DEFAULT_REPLY_STYLE).toContain("không viết tắt");
    expect(DEFAULT_REPLY_STYLE).toContain("1 đến 3 câu");
    expect(DEFAULT_REPLY_STYLE).toContain("[giá?]");
    expect(DEFAULT_REPLY_STYLE).toMatch(/giá, ngày giờ, số tài khoản/);
    expect(DEFAULT_REPLY_STYLE).not.toContain(TEST_OWNER.name);
  });
});
