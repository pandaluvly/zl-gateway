-- Rollback: DELETE FROM tasks WHERE thread_id IS NULL; DROP INDEX tasks_manual_fingerprint_key; ALTER TABLE tasks DROP CONSTRAINT tasks_source_thread_check; ALTER TABLE tasks DROP COLUMN source; ALTER TABLE tasks ALTER COLUMN thread_id SET NOT NULL; DELETE FROM schema_migrations WHERE version = '0006';
-- Việc chủ hộp thư tự thêm (không gắn cuộc chat nào): thread_id để trống, source = 'manual'.

ALTER TABLE tasks ALTER COLUMN thread_id DROP NOT NULL;

ALTER TABLE tasks ADD COLUMN source text NOT NULL DEFAULT 'zalo' CHECK (source IN ('zalo', 'manual'));

-- Việc manual khi và chỉ khi không có thread.
ALTER TABLE tasks ADD CONSTRAINT tasks_source_thread_check CHECK ((source = 'manual') = (thread_id IS NULL));

-- UNIQUE (thread_id, fingerprint) không chặn trùng khi thread_id NULL (NULL khác nhau), nên cần index riêng.
CREATE UNIQUE INDEX tasks_manual_fingerprint_key ON tasks (fingerprint) WHERE thread_id IS NULL;
