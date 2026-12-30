import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DbSessionProvider } from "../session/dbSessionProvider.js";
import { requestQr, takeQrRequest } from "../session/qrRequest.js";
import { listMigrations, migrate } from "./migrate.js";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const integrationDatabaseUrl = testDatabaseUrl ?? "";

describe("listMigrations", () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "zalo-gateway-migrations-"));
    await Promise.all([
      writeFile(join(directory, "0002_second.sql"), "SELECT 2;"),
      writeFile(join(directory, "0001_first.sql"), "SELECT 1;"),
      writeFile(join(directory, "notes.sql"), "SELECT 3;"),
    ]);
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("reads only numbered SQL files in version order", async () => {
    await expect(listMigrations(directory)).resolves.toMatchObject([
      { version: "0001", filename: "0001_first.sql", sql: "SELECT 1;" },
      { version: "0002", filename: "0002_second.sql", sql: "SELECT 2;" },
    ]);
  });
});

describe.skipIf(!testDatabaseUrl)("migrate", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: testDatabaseUrl });
    await client.connect();
    await client.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  });

  afterAll(async () => {
    await client.end();
  });

  it("applies an empty database once and is a no-op on the second run", async () => {
    await expect(migrate(integrationDatabaseUrl)).resolves.toEqual(["0001_init.sql", "0002_directory_sync.sql", "0003_qr_request.sql", "0004_membership_tag_rules.sql", "0005_tasks.sql", "0006_manual_tasks.sql", "0007_outbox_api_task_read.sql", "0008_events.sql", "0009_outbox_files.sql", "0010_outbox_files_disk.sql", "0011_message_reactions.sql", "0012_outbox_kinds.sql", "0013_zalo_actions.sql", "0014_label_backups.sql", "0015_confirmations.sql", "0016_transcripts.sql", "0017_confirm_webhook.sql", "0018_missed_since.sql", "0019_action_files.sql", "0020_outbox_voice_video.sql", "0021_people_contact_name.sql"]);
    await expect(migrate(integrationDatabaseUrl)).resolves.toEqual([]);

    await expect(
      client.query("SELECT version FROM schema_migrations ORDER BY version"),
    ).resolves.toMatchObject({ rows: [{ version: "0001" }, { version: "0002" }, { version: "0003" }, { version: "0004" }, { version: "0005" }, { version: "0006" }, { version: "0007" }, { version: "0008" }, { version: "0009" }, { version: "0010" }, { version: "0011" }, { version: "0012" }, { version: "0013" }, { version: "0014" }, { version: "0015" }, { version: "0016" }, { version: "0017" }, { version: "0018" }, { version: "0019" }, { version: "0020" }, { version: "0021" }] });
  });

  it("enforces message identity, accent-insensitive search, and non-empty API key scope", async () => {
    const account = await client.query<{ id: string }>(
      "INSERT INTO accounts (zalo_uid) VALUES ('account-1') RETURNING id",
    );
    const accountId = account.rows[0]?.id;
    if (!accountId) throw new Error("Fixture account was not created");

    await client.query(
      "INSERT INTO threads (id, account_id, type) VALUES ('thread-1', $1, 'group')",
      [accountId],
    );
    await client.query(
      `INSERT INTO messages (msg_id, thread_id, sender_name, ts, text, raw)
       VALUES ('message-1', 'thread-1', 'Minh', now(), 'Công việc', '{}')`,
    );

    await expect(
      client.query(
        `INSERT INTO messages (msg_id, thread_id, ts, raw)
         VALUES ('message-1', 'thread-1', now(), '{}')`,
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      client.query(
        "SELECT id FROM messages WHERE search @@ plainto_tsquery('simple', f_unaccent('cong viec'))",
      ),
    ).resolves.toMatchObject({ rows: [{ id: expect.any(String) }] });

    await expect(
      client.query("INSERT INTO api_keys (name, key_hash) VALUES ('empty', 'hash')"),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("accepts the membership tag source and still rejects unknown ones", async () => {
    await client.query("INSERT INTO accounts (zalo_uid) VALUES ('account-m') ON CONFLICT DO NOTHING");
    await client.query("INSERT INTO threads (id, account_id, type) SELECT 'thread-m', id, 'user' FROM accounts WHERE zalo_uid='account-m'");
    await client.query("INSERT INTO tags (name) VALUES ('tag-m')");
    await expect(client.query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ('thread-m','tag-m','membership')")).resolves.toBeDefined();
    await expect(client.query("INSERT INTO thread_tags (thread_id,tag,source) VALUES ('thread-m','tag-m','other')")).rejects.toMatchObject({ code: "23514" });
    await expect(client.query("INSERT INTO membership_tag_rules (group_tag,dm_tag) VALUES ('tag-m','tag-m'),('tag-m','tag-m')")).rejects.toMatchObject({ code: "23505" });
    await client.query("DELETE FROM thread_tags WHERE thread_id='thread-m'");
  });

  // Chung file với migrate vì các test này dùng chung một database và nó bị DROP SCHEMA ở trên.
  it("consumes a fresh QR request once, ignores a stale one, and keeps a single encrypted session", async () => {
    await client.query("TRUNCATE accounts CASCADE");
    const pool = client as never;
    const sessions = new DbSessionProvider(pool, Buffer.alloc(32, 7));
    const credentials = { imei: "i", cookie: [], userAgent: "u" };

    await expect(takeQrRequest(pool)).resolves.toBe(false);
    await requestQr(pool); // chưa có tài khoản nào: tạo dòng tạm
    await expect(takeQrRequest(pool)).resolves.toBe(true);
    await expect(takeQrRequest(pool)).resolves.toBe(false);
    await client.query("UPDATE accounts SET qr_requested_at=now()-interval '11 minutes'");
    await expect(takeQrRequest(pool)).resolves.toBe(false);

    await sessions.save(credentials, "uid-a");
    await expect(client.query("SELECT zalo_uid,status FROM accounts")).resolves.toMatchObject({ rows: [{ zalo_uid: "uid-a", status: "active" }] });
    await expect(sessions.load()).resolves.toEqual(credentials);

    await client.query("UPDATE accounts SET status='need_qr'");
    await expect(sessions.load()).resolves.toBeNull();

    await sessions.save({ ...credentials, imei: "j" }, "uid-a");
    await sessions.save({ ...credentials, imei: "k" }, "uid-b");
    await expect(client.query("SELECT zalo_uid,session_ciphertext IS NOT NULL AS has FROM accounts ORDER BY zalo_uid"))
      .resolves.toMatchObject({ rows: [{ zalo_uid: "uid-a", has: false }, { zalo_uid: "uid-b", has: true }] });
    await expect(sessions.load()).resolves.toMatchObject({ imei: "k" });
  });
});
