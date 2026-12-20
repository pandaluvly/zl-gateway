import type { Pool } from "pg";
import { vi } from "vitest";

type QueryFn = (sql: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;

/** Thêm `connect()` vào pool giả: client trả về dùng chung `query` của pool, nên test vẫn đọc được mọi câu SQL (kể cả BEGIN/COMMIT). */
export function withConnect<T extends { query: QueryFn }>(pool: T): T & { release: ReturnType<typeof vi.fn> } {
  const release = vi.fn();
  return Object.assign(pool, { release, connect: vi.fn(async () => ({ query: pool.query, release })) });
}

/** Pool thật nhưng client mượn từ `connect()` ném lỗi khi gặp câu SQL bắt đầu bằng `prefix` (giả lỗi giữa transaction). */
export function failOnQuery(pool: Pool, prefix: string): Pool {
  // pool.query nội bộ gọi this.connect(callback), nên query phải trỏ về pool gốc.
  return Object.assign(Object.create(pool) as Pool, {
    query: pool.query.bind(pool),
    connect: async () => {
      const client = await pool.connect();
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      client.query = ((sql: unknown, ...rest: unknown[]) => {
        if (typeof sql === "string" && sql.startsWith(prefix)) return Promise.reject(new Error("boom"));
        return query(sql, ...rest);
      }) as never;
      return client;
    },
  });
}
