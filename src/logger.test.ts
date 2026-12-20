import { describe, expect, it } from "vitest";

import { redact } from "./logger.js";

describe("redact", () => {
  it("che khoá bí mật ở mọi kiểu viết, lồng sâu và trong mảng", () => {
    const input = {
      SESSION_ENC_KEY: "k1",
      sessionEncKey: "k2",
      telegramBotToken: "k3",
      "set-cookie": ["k4"],
      cookies: "k5",
      secret_key: "k6",
      "x-session-id": "k7",
      DATABASE_URL: "postgres://u:k8@h/db",
      nested: { deep: [{ imei: "k9", authorization: "Bearer k10", password: "k11", apiKey: "k12" }] },
      threadId: "giu-nguyen",
      text: "giu-nguyen"
    };

    const output = JSON.stringify(redact(input));

    for (let i = 1; i <= 12; i += 1) {
      expect(output).not.toContain(`k${i}`);
    }
    expect(output).toContain("giu-nguyen");
  });

  it("handles circular values, errors, and postgres passwords", () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const output = JSON.stringify(redact({ circular, error: new Error("postgres://user:password@host/db") }));
    expect(output).toContain("[Circular]");
    expect(output).toContain('"name":"Error"');
    expect(output).toContain("postgres://user:***@host/db");
    expect(output).not.toContain("password@host");
  });
});
