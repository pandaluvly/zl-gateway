import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { EVENT_TYPES as CLIENT_EVENT_TYPES } from "../../client/src/index.js";
import { EVENT_TYPES, WEBHOOK_EVENT_TYPES } from "./events.js";
import { signedHeaders, signV2 } from "./webhooks.js";

type Schemas = { components: { schemas: Record<string, { enum: string[] }> } };
const openapi = parse(readFileSync(new URL("../../openapi.yaml", import.meta.url), "utf8")) as Schemas;

describe("event types", () => {
  it("is one closed list shared by the gateway, the client and openapi.yaml", () => {
    expect([...CLIENT_EVENT_TYPES]).toEqual([...EVENT_TYPES]);
    expect(openapi.components.schemas.EventType?.enum).toEqual([...EVENT_TYPES]);
    expect(openapi.components.schemas.WebhookEventType?.enum).toEqual([...WEBHOOK_EVENT_TYPES]);
    // message.created chỉ để đăng ký webhook, không phát qua POST /v1/events.
    expect(EVENT_TYPES).not.toContain("message.created");
    expect(WEBHOOK_EVENT_TYPES[0]).toBe("message.created");
  });
});

describe("webhook signatures", () => {
  it("signs V2 as hex HMAC-SHA256 of `<timestamp>.<body>`, and keeps the old headers on the same timestamp", () => {
    const body = JSON.stringify({ event_type: "alert.urgent", event: { id: "1" } });
    const headers = signedHeaders("bí-mật", body, "evt-1", 1_765_000_000_999);
    expect(headers["X-Webhook-Timestamp"]).toBe("1765000000");
    expect(headers["x-zg-timestamp"]).toBe("1765000000");
    expect(headers["X-Webhook-Signature-V2"]).toBe(createHmac("sha256", "bí-mật").update(`1765000000.${body}`).digest("hex"));
    expect(headers["X-Webhook-Signature-V2"]).toBe(signV2("bí-mật", "1765000000", body));
    expect(headers["x-zg-signature"]).toBe(`sha256=${createHmac("sha256", "bí-mật").update(body).digest("hex")}`);
    expect(headers["X-Request-ID"]).toBe("evt-1");
    expect(headers["content-type"]).toBe("application/json");
  });
});
