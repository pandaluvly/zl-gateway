import { createServer, type AddressInfo, type Socket } from "node:net";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { isConnectionError } from "../errors.js";
import { createPool } from "./pool.js";
import { tryZaloApiLock } from "./zaloApiLock.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const failure = (work: Promise<unknown>) => work.then(() => { throw new Error("expected a failure"); }, (error: unknown) => error);

describe("createPool", () => {
  it("bounds connections, queries, and idle time", async () => {
    const pool = createPool("postgres://u:p@127.0.0.1:1/db");
    expect(pool.options).toMatchObject({ connectionTimeoutMillis: 5000, query_timeout: 15_000, idleTimeoutMillis: 30_000, max: 5 });
    expect(pool.listenerCount("error")).toBe(1);
    await pool.end();
  });

  it("classifies a connection timeout as a connection error", async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const pool = createPool(`postgres://u:p@127.0.0.1:${(silent.address() as AddressInfo).port}/db`);
    try {
      expect(isConnectionError(await failure(pool.query("SELECT 1")))).toBe(true);
    } finally {
      await pool.end();
      for (const socket of sockets) socket.destroy();
      silent.close();
    }
  }, 10_000);
});

describe.skipIf(!testDatabaseUrl)("database timeouts and the Zalo API lock", () => {
  it("classifies a query timeout as a connection error", async () => {
    const client = new Client({ connectionString: testDatabaseUrl, query_timeout: 100 });
    await client.connect();
    try {
      expect(isConnectionError(await failure(client.query("SELECT pg_sleep(1)")))).toBe(true);
    } finally {
      await client.end();
    }
  });

  it("lets only one holder take the lock at a time", async () => {
    const first = await tryZaloApiLock(testDatabaseUrl!);
    expect(first).not.toBeNull();
    await expect(tryZaloApiLock(testDatabaseUrl!)).resolves.toBeNull();
    await first?.();
    const second = await tryZaloApiLock(testDatabaseUrl!);
    expect(second).not.toBeNull();
    await second?.();
  });
});
