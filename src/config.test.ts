import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { confirmSettings } from "./confirm/settings.js";
import { isQuietGroupAllowed, isRecentIncomingRequired, loadConfig, readSendMaxPer10Min, readSendMaxPerDay } from "./config.js";

const validEnvironment = {
  DATABASE_URL: "postgresql://gateway:password@localhost:5432/zalo_gateway",
  SESSION_ENC_KEY: Buffer.alloc(32, 7).toString("base64")
};

describe("loadConfig", () => {
  it("names missing variables without exposing supplied secrets", () => {
    const secret = "do-not-leak-this-secret";

    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: secret })).toThrow(
      "DATABASE_URL, SESSION_ENC_KEY"
    );
    expect(() => loadConfig({ TELEGRAM_BOT_TOKEN: secret })).not.toThrow(secret);
  });

  it("rejects a SESSION_ENC_KEY that does not decode to 32 bytes", () => {
    expect(() => loadConfig({ ...validEnvironment, SESSION_ENC_KEY: Buffer.alloc(31).toString("base64") }))
      .toThrow("SESSION_ENC_KEY");
  });

  it("rejects the public example key", async () => {
    const example = /^SESSION_ENC_KEY=(.+)$/m.exec(await readFile(".env.example", "utf8"))?.[1];
    expect(() => loadConfig({ ...validEnvironment, SESSION_ENC_KEY: example })).toThrow("SESSION_ENC_KEY");
  });

  it("takes a confirmation webhook only with a long secret and an address the code cannot leak from", () => {
    const load = (extra: object) => () => loadConfig({ ...validEnvironment, CONFIRM_CHANNEL: "webhook", ...extra });
    const secret = "s".repeat(32);
    for (const url of ["https://bridge.example.com/zalo", "http://confirm-bridge:3000/ask", "http://100.64.1.2/a", "http://127.0.0.1:9/a"]) {
      expect(confirmSettings(load({ CONFIRM_WEBHOOK_URL: url, CONFIRM_WEBHOOK_SECRET: secret })())).toEqual({ channel: "webhook", webhook: { url, secret } });
    }
    for (const url of ["http://bridge.example.com/a", "http://8.8.8.8/a", "https://a:b@bridge.example.com", "ftp://x/a", "no"]) {
      expect(load({ CONFIRM_WEBHOOK_URL: url, CONFIRM_WEBHOOK_SECRET: secret }), url).toThrow("CONFIRM_WEBHOOK_URL");
    }
    expect(load({ CONFIRM_WEBHOOK_SECRET: secret })).toThrow("CONFIRM_WEBHOOK_URL");
    expect(load({ CONFIRM_WEBHOOK_URL: "https://b.example.com" })).toThrow("CONFIRM_WEBHOOK_SECRET");
    expect(load({ CONFIRM_WEBHOOK_URL: "https://b.example.com", CONFIRM_WEBHOOK_SECRET: "short" })).toThrow("CONFIRM_WEBHOOK_SECRET");
  });

  it("defaults CONFIRM_CHANNEL to off, and refuses to start with a half-configured Telegram confirmation", () => {
    const load = (extra: Record<string, string>) => () => loadConfig({ ...validEnvironment, ...extra });
    const telegram = { CONFIRM_CHANNEL: "telegram", TELEGRAM_BOT_TOKEN: "1:x" };
    expect(confirmSettings(loadConfig(validEnvironment))).toEqual({ channel: "off" });
    expect(confirmSettings(load({ CONFIRM_CHANNEL: "cli" })())).toEqual({ channel: "cli" });
    expect(load({ CONFIRM_CHANNEL: "telegram", TELEGRAM_CHAT_ID: "42" })).toThrow("TELEGRAM_BOT_TOKEN");
    expect(load({ ...telegram })).toThrow("TELEGRAM_CHAT_ID");
    expect(load({ ...telegram, TELEGRAM_CHAT_ID: "@nhom" })).toThrow("TELEGRAM_CHAT_ID");
    // Chat là nhóm: ai trong nhóm cũng thấy nút, nên phải khai ai là chủ.
    expect(load({ ...telegram, TELEGRAM_CHAT_ID: "-100" })).toThrow("TELEGRAM_OWNER_ID");
    expect(load({ ...telegram, TELEGRAM_CHAT_ID: "-100", TELEGRAM_OWNER_ID: "-5" })).toThrow("TELEGRAM_OWNER_ID");
    // Báo động vào nhóm, xác nhận vào chat riêng: người bấm là chủ chat riêng đó.
    expect(confirmSettings(load({ ...telegram, TELEGRAM_CHAT_ID: "-100", CONFIRM_TELEGRAM_CHAT_ID: "42" })())).toMatchObject({ telegram: { chatId: "42", ownerId: "42" } });
    expect(load({ ...telegram, TELEGRAM_CHAT_ID: "42", CONFIRM_TELEGRAM_CHAT_ID: "-100" })).toThrow("TELEGRAM_OWNER_ID");
    expect(load({ ...telegram, TELEGRAM_CHAT_ID: "42", CONFIRM_TELEGRAM_CHAT_ID: "@nhom" })).toThrow("CONFIRM_TELEGRAM_CHAT_ID");
    expect(load({ CONFIRM_CHANNEL: "slack" })).toThrow("CONFIRM_CHANNEL");
    expect(confirmSettings(load({ ...telegram, TELEGRAM_CHAT_ID: "42" })())).toEqual({ channel: "telegram", telegram: { botToken: "1:x", chatId: "42", ownerId: "42", receive: "poll" } });
    expect(confirmSettings(load({ ...telegram, TELEGRAM_CHAT_ID: "-100", TELEGRAM_OWNER_ID: "7", CONFIRM_TELEGRAM_RECEIVE: "relay", CONFIRM_TELEGRAM_BOT_TOKEN: "2:y" })()))
      .toEqual({ channel: "telegram", telegram: { botToken: "2:y", chatId: "-100", ownerId: "7", receive: "relay" } });
  });

  it("defaults SEND_MODE to off", () => {
    expect(loadConfig(validEnvironment).SEND_MODE).toBe("off");
  });

  it("defaults SEND_MAX_PER_DAY to 50 and refuses to start above 100", () => {
    expect(loadConfig(validEnvironment).SEND_MAX_PER_DAY).toBe(50);
    expect(loadConfig({ ...validEnvironment, SEND_MAX_PER_DAY: "90" }).SEND_MAX_PER_DAY).toBe(90);
    for (const value of ["101", "0", "-1", "1.5", "nhiều", ""]) {
      expect(() => loadConfig({ ...validEnvironment, SEND_MAX_PER_DAY: value })).toThrow("SEND_MAX_PER_DAY");
    }
  });

  it("defaults SEND_MAX_PER_10_MIN to 10, refuses to start above 30 and falls back to 10 when unreadable", () => {
    expect(loadConfig(validEnvironment).SEND_MAX_PER_10_MIN).toBe(10);
    expect(loadConfig({ ...validEnvironment, SEND_MAX_PER_10_MIN: "30" }).SEND_MAX_PER_10_MIN).toBe(30);
    expect(readSendMaxPer10Min({})).toBe(10);
    expect(readSendMaxPer10Min({ SEND_MAX_PER_10_MIN: "30" })).toBe(30);
    for (const value of ["31", "0", "-1", "1.5", "nhiều", ""]) {
      expect(() => loadConfig({ ...validEnvironment, SEND_MAX_PER_10_MIN: value })).toThrow("SEND_MAX_PER_10_MIN");
      expect(readSendMaxPer10Min({ SEND_MAX_PER_10_MIN: value })).toBe(10);
    }
  });

  it("asks for a recent message from someone else unless RECENT_INCOMING_CHECK is exactly off", () => {
    expect(loadConfig(validEnvironment).RECENT_INCOMING_CHECK).toBe("on");
    expect(isRecentIncomingRequired({})).toBe(true);
    expect(isRecentIncomingRequired({ RECENT_INCOMING_CHECK: "off" })).toBe(false);
    for (const value of ["", "OFF", "false", "0"]) {
      expect(() => loadConfig({ ...validEnvironment, RECENT_INCOMING_CHECK: value })).toThrow("RECENT_INCOMING_CHECK");
      expect(isRecentIncomingRequired({ RECENT_INCOMING_CHECK: value })).toBe(true);
    }
  });

  it("matches SEND_QUIET_GROUPS by exact id and refuses wildcards", () => {
    expect(isQuietGroupAllowed("12", {})).toBe(false);
    expect(isQuietGroupAllowed("12", { SEND_QUIET_GROUPS: "34, 12" })).toBe(true);
    expect(isQuietGroupAllowed("1", { SEND_QUIET_GROUPS: "34,12" })).toBe(false);
    for (const value of ["", " "]) {
      expect(loadConfig({ ...validEnvironment, SEND_QUIET_GROUPS: value }).SEND_QUIET_GROUPS).toBe(value);
      expect(isQuietGroupAllowed("", { SEND_QUIET_GROUPS: value })).toBe(false);
    }
    for (const value of ["*", "12,*", "12;34", "12,,34", "groups"]) {
      expect(() => loadConfig({ ...validEnvironment, SEND_QUIET_GROUPS: value })).toThrow("SEND_QUIET_GROUPS");
      expect(isQuietGroupAllowed("12", { SEND_QUIET_GROUPS: value })).toBe(false);
    }
  });

  it("never raises the daily cap on a value it cannot read", () => {
    expect(readSendMaxPerDay({})).toBe(50);
    expect(readSendMaxPerDay({ SEND_MAX_PER_DAY: "90" })).toBe(90);
    for (const value of ["101", "0", "Infinity", "nhiều", ""]) expect(readSendMaxPerDay({ SEND_MAX_PER_DAY: value })).toBe(50);
  });
});
