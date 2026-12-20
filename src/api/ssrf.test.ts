import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { checkWebhookUrl, isAllowedAddress, WebhookUrlError } from "./ssrf.js";
import { postWebhook, signBody } from "./webhooks.js";

describe("webhook address allow list", () => {
  it.each([
    ["100.64.0.0", true], ["100.101.102.103", true], ["100.127.255.255", true], ["100.63.255.255", false], ["100.128.0.0", false],
    ["10.0.0.1", true], ["10.255.255.255", true], ["11.0.0.1", false],
    ["172.16.0.1", true], ["172.31.255.255", true], ["172.15.255.255", false], ["172.32.0.0", false],
    ["192.168.1.1", true], ["192.169.0.1", false],
    ["127.0.0.1", false], ["127.255.255.254", false], ["169.254.169.254", false], ["0.0.0.0", false],
    ["8.8.8.8", false], ["224.0.0.1", false], ["255.255.255.255", false],
    ["::1", false], ["::", false], ["::ffff:10.0.0.1", false], ["fd7a:115c:a1e0::1", false], ["not-an-ip", false],
  ])("%s allowed=%s", (address, expected) => {
    expect(isAllowedAddress(address)).toBe(expected);
  });
});

describe("checkWebhookUrl", () => {
  const to = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

  it.each([
    "http://127.0.0.1", "http://169.254.169.254/latest/meta-data", "http://8.8.8.8", "http://0.0.0.0", "http://[::1]/",
    "http://[::ffff:127.0.0.1]/", "http://2130706433/", "http://0x7f.1/", "ftp://10.0.0.1/", "file:///etc/passwd",
    "http://user:pass@10.0.0.1/", "not a url",
  ])("rejects %s", async (url) => {
    await expect(checkWebhookUrl(url)).rejects.toBeInstanceOf(WebhookUrlError);
  });

  it("accepts a private literal address and a tailnet name with its IPv6 record", async () => {
    await expect(checkWebhookUrl("https://10.1.2.3:8443/hook")).resolves.toMatchObject({ address: "10.1.2.3" });
    await expect(checkWebhookUrl("http://box.tail.ts.net/hook", to("fd7a:115c:a1e0::1", "100.65.1.2"))).resolves.toMatchObject({ address: "100.65.1.2" });
  });

  it.each([
    ["a public address", ["93.184.216.34"]],
    ["one public address among private ones", ["10.0.0.1", "8.8.8.8"]],
    ["loopback", ["::1", "127.0.0.1"]],
    ["a public IPv6 address", ["10.0.0.1", "2001:4860:4860::8888"]],
    ["IPv6 only", ["fd00::1"]],
    ["nothing", []],
  ])("rejects a name resolving to %s", async (_label, addresses) => {
    await expect(checkWebhookUrl("http://hook.example/x", to(...addresses))).rejects.toBeInstanceOf(WebhookUrlError);
  });

  it("rejects a name that cannot be resolved", async () => {
    await expect(checkWebhookUrl("http://hook.example/x", async () => { throw new Error("ENOTFOUND"); })).rejects.toBeInstanceOf(WebhookUrlError);
  });
});

describe("postWebhook", () => {
  const seen = vi.fn<(url: string, host: string, signature: string, body: string) => void>();
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        seen(request.url ?? "", request.headers.host ?? "", String(request.headers["x-zg-signature"]), body);
        if (request.url === "/redirect") response.writeHead(302, { location: "/followed" }).end();
        else response.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));

  // Tên .invalid không phân giải được: nhận được request nghĩa là đã nối đúng IP ghim sẵn.
  const target = (path: string) => ({ url: new URL(`http://hook.invalid:${port}${path}`), address: "127.0.0.1" });

  it("connects to the checked address, keeps the Host name, and sends a verifiable signature", async () => {
    const body = JSON.stringify({ event: "message.created", message: { text: "Công việc" } });
    await expect(postWebhook(target("/hook"), body, { "x-zg-signature": signBody("s3cret", body) })).resolves.toBe(204);
    const expected = `sha256=${createHmac("sha256", "s3cret").update(body, "utf8").digest("hex")}`;
    expect(seen).toHaveBeenLastCalledWith("/hook", `hook.invalid:${port}`, expected, body);
  });

  it("does not follow redirects", async () => {
    seen.mockClear();
    await expect(postWebhook(target("/redirect"), "{}", {})).resolves.toBe(302);
    expect(seen).toHaveBeenCalledOnce();
  });
});
