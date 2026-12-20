import { Pool } from "pg";
import { errorCode } from "../errors.js";
import { logger } from "../logger.js";

export function createPool(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 5000,
    query_timeout: 15_000,
    idleTimeoutMillis: 30_000,
    max: 5,
  });
  // Không nghe "error" thì DB khởi động lại làm sập tiến trình, kéo theo đăng nhập Zalo lại.
  pool.on("error", (error) => logger.warn("idle database connection failed", { code: errorCode(error) ?? null }));
  return pool;
}
