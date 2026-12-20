// Database tạm, đã chạy migration, riêng cho từng file test (migrate.test.ts DROP SCHEMA của database gốc).
import { Client, Pool } from "pg";
import { migrate } from "../db/migrate.js";

export async function createTestDatabase(baseUrl: string, prefix: string) {
  const name = `${prefix}_${process.pid}_${Date.now()}`;
  const admin = new Client({ connectionString: baseUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  await migrate(url.toString());
  const pool = new Pool({ connectionString: url.toString(), max: 5 });
  return {
    pool,
    drop: async (): Promise<void> => {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.end();
    },
  };
}
