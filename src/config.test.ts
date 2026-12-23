import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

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

  it("defaults SEND_MODE to off", () => {
    expect(loadConfig(validEnvironment).SEND_MODE).toBe("off");
  });
});
