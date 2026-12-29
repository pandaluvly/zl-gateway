// Điểm chạy của `zg`. Key đọc từ keychain (service zalo-gateway-api, account zg-cli) lúc chạy, không ghi ra đâu.
import { execFile, execFileSync } from "node:child_process";
import { setDefaultResultOrder } from "node:dns";
import { setDefaultAutoSelectFamily } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "../../client/src/index.js";
import { capture, sandboxed } from "./media.js";
import { run, type MediaDeps } from "./zg.js";

// Địa chỉ gateway: biến ZG_URL (vd http://<IP tailnet>:8790). Không đặt thì gọi gateway chạy trên chính máy này.
const DEFAULT_URL = "http://localhost:8790";

// Mạng nhà không đi được IPv6. Để mặc định, Node thử IPv4 và IPv6 song song với hạn 250 ms mỗi địa chỉ, nên máy chủ Zalo
// trả lời chậm là "fetch failed" (ETIMEDOUT) chập chờn. Chỉ đi IPv4, chờ theo hạn tải của lệnh (giống gateway ép IPv4).
setDefaultResultOrder("ipv4first");
setDefaultAutoSelectFamily(false);

// File tạm (kể cả file chữ, ảnh thu nhỏ do lệnh đổi định dạng sinh ra) chỉ chủ máy đọc được.
process.umask(0o077);

function readKey(): string {
  try {
    return execFileSync("security", ["find-generic-password", "-s", "zalo-gateway-api", "-a", "zg-cli", "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error("không đọc được key trong keychain (service zalo-gateway-api, account zg-cli)");
  }
}

// Lệnh đổi định dạng chạy thẳng (không qua shell), trong sandbox cấm mạng; thiếu lệnh, lỗi hay quá giờ đều trả false.
const exec: MediaDeps["exec"] = (command, args, timeoutMs) =>
  new Promise((resolve) => {
    const [file, argv] = sandboxed(command, args, process.platform);
    execFile(file, argv, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error) => resolve(!error));
  });

const code = await run(
  process.argv.slice(2),
  () => createClient({ baseUrl: process.env.ZG_URL ?? DEFAULT_URL, apiKey: readKey(), timeoutMs: 20_000 }),
  { out: (line) => console.log(line), err: (line) => console.error(line), now: () => new Date() },
  { fetch, exec, capture, tmpRoot: join(tmpdir(), "zg-xem") },
);
process.exitCode = code;
