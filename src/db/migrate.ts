import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "pg";

export type Migration = Readonly<{
  version: string;
  filename: string;
  sql: string;
}>;

const migrationFilename = /^(\d{4})_[a-z0-9_-]+\.sql$/i;
const migrationLock = "zalo_gateway_migrations";

export async function listMigrations(directory: string): Promise<Migration[]> {
  const filenames = (await readdir(directory))
    .filter((filename) => migrationFilename.test(filename))
    .sort((left, right) => left.localeCompare(right));

  const migrations = await Promise.all(
    filenames.map(async (filename) => ({
      version: filename.slice(0, 4),
      filename,
      sql: await readFile(join(directory, filename), "utf8"),
    })),
  );

  for (const [index, migration] of migrations.entries()) {
    if (index > 0 && migration.version === migrations[index - 1]?.version) {
      throw new Error(`Duplicate migration version: ${migration.version}`);
    }
  }

  return migrations;
}

export async function migrate(
  connectionString: string,
  migrationsDirectory = join(dirname(fileURLToPath(import.meta.url)), "migrations"),
): Promise<string[]> {
  const migrations = await listMigrations(migrationsDirectory);
  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [migrationLock]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const appliedResult = await client.query<{ version: string }>(
      "SELECT version FROM schema_migrations",
    );
    const applied = new Set(appliedResult.rows.map((row) => row.version));
    const migrated: string[] = [];

    for (const migration of migrations) {
      if (applied.has(migration.version)) continue;

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migration.version]);
        await client.query("COMMIT");
        migrated.push(migration.filename);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    return migrated;
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [migrationLock]);
    } finally {
      await client.end();
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required to run migrations");
  }

  const migrated = await migrate(connectionString);
  process.stdout.write(
    `${migrated.length === 0 ? "No migrations to apply." : `Applied: ${migrated.join(", ")}`}\n`,
  );
}
