import { Client } from "pg";
import { backoffMs, errorCode } from "../errors.js";
import { logger } from "../logger.js";

// Advisory lock: chỉ một tiến trình được dùng phiên Zalo tại một thời điểm.
export const ZALO_API_LOCK = "zalo_gateway_zalo_api";

// Không đặt query_timeout: pg_advisory_lock được phép chờ lâu.
const lockClient = (connectionString: string): Client =>
  new Client({ connectionString, connectionTimeoutMillis: 5000, keepAlive: true });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Cho daemon: chờ tới khi lấy được khoá rồi giữ suốt đời tiến trình.
 * Khoá mất theo kết nối nên kết nối đứt thì lấy lại.
 */
export async function holdZaloApiLock(connectionString: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const client = lockClient(connectionString);
    let held = false;
    client.on("error", (error) => {
      logger.warn("Zalo API lock connection failed", { code: errorCode(error) ?? null });
      if (!held) return;
      held = false;
      void holdZaloApiLock(connectionString);
    });
    try {
      await client.connect();
      logger.info("acquiring Zalo API lock");
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [ZALO_API_LOCK]);
      held = true;
      return;
    } catch (error) {
      logger.warn("could not acquire Zalo API lock", { code: errorCode(error) ?? null });
      void client.end().catch(() => undefined);
      await sleep(backoffMs(attempt));
    }
  }
}

/** Cho CLI: không chờ. Trả hàm nhả khoá, hoặc null nếu tiến trình khác đang giữ. */
export async function tryZaloApiLock(connectionString: string): Promise<(() => Promise<void>) | null> {
  const client = lockClient(connectionString);
  client.on("error", (error) => logger.warn("Zalo API lock connection failed", { code: errorCode(error) ?? null }));
  await client.connect();
  let locked = false;
  try {
    const result = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [ZALO_API_LOCK]);
    locked = result.rows[0]?.locked === true;
  } finally {
    if (!locked) await client.end();
  }
  return locked ? () => client.end() : null;
}
