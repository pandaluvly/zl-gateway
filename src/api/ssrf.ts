// Webhook chỉ được tới tailnet hoặc mạng docker/nội bộ. Kiểm cả lúc đăng ký lẫn lúc gửi.
import { lookup } from "node:dns/promises";
import { BlockList, isIP, isIPv4 } from "node:net";

export type ResolvedAddress = Readonly<{ address: string; family: number }>;
export type Resolver = (host: string) => Promise<readonly ResolvedAddress[]>;
/** `address` là IPv4 đã kiểm; người gửi phải nối đúng vào nó, không phân giải DNS lần nữa. */
export type WebhookTarget = Readonly<{ url: URL; address: string }>;

// Danh sách cho phép: loopback, link-local, 0.0.0.0, IP public… bị loại vì không nằm trong đây.
const allowed = new BlockList();
allowed.addSubnet("100.64.0.0", 10, "ipv4");
allowed.addSubnet("10.0.0.0", 8, "ipv4");
allowed.addSubnet("172.16.0.0", 12, "ipv4");
allowed.addSubnet("192.168.0.0", 16, "ipv4");

// Tên MagicDNS của tailnet trả cả bản ghi AAAA (unique-local). Chấp nhận chúng nhưng không bao giờ nối tới.
const uniqueLocal = new BlockList();
uniqueLocal.addSubnet("fc00::", 7, "ipv6");

export const isAllowedAddress = (address: string): boolean => isIPv4(address) && allowed.check(address, "ipv4");

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

const dnsResolve: Resolver = (host) => lookup(host, { all: true, verbatim: true });

async function resolveWithin(resolve: Resolver, host: string, ms: number): Promise<readonly ResolvedAddress[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      resolve(host),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("DNS timeout")), ms); }),
    ]);
  } catch {
    throw new WebhookUrlError("Webhook host cannot be resolved");
  } finally {
    clearTimeout(timer);
  }
}

export async function checkWebhookUrl(raw: string, resolve: Resolver = dnsResolve): Promise<WebhookTarget> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError("Webhook URL is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WebhookUrlError("Webhook URL must use http or https");
  if (url.username || url.password) throw new WebhookUrlError("Webhook URL must not contain credentials");

  // URL đã chuẩn hoá các dạng lạ (2130706433, 0x7f.1) về dạng chấm; IPv6 nằm trong ngoặc vuông.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolveWithin(resolve, host, 5000);
  const refused = () => new WebhookUrlError("Webhook host must resolve to a tailnet or private network address");
  if (!addresses.every(({ address, family }) => family === 4 ? isAllowedAddress(address) : uniqueLocal.check(address, "ipv6"))) throw refused();
  const target = addresses.find(({ family }) => family === 4);
  if (!target) throw refused();
  return { url, address: target.address };
}
