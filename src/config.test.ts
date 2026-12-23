import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { confirmSettings } from "./confirm/settings.js";
import { loadConfig } from "./config.js";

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
});
