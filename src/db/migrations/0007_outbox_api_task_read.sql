-- Rollback: DROP INDEX outbox_status_sent_at_idx; DROP INDEX outbox_thread_id_created_at_idx; ALTER TABLE api_keys DROP COLUMN can_draft; ALTER TABLE api_keys DROP COLUMN can_read_tasks; DELETE FROM schema_migrations WHERE version = '0007';
-- Tách quyền đọc việc khỏi quyền ghi việc, và thêm quyền nháp tin (outbox). Mặc định tắt cả hai.

ALTER TABLE api_keys ADD COLUMN can_read_tasks boolean NOT NULL DEFAULT false;
ALTER TABLE api_keys ADD COLUMN can_draft boolean NOT NULL DEFAULT false;

-- Key đang ghi được việc thì vẫn đọc được như trước.
UPDATE api_keys SET can_read_tasks = can_write_tasks;

-- Liệt kê nháp theo thread (mới nhất trước) và đếm tin đã gửi cho trần gửi.
CREATE INDEX outbox_thread_id_created_at_idx ON outbox (thread_id, created_at DESC);
CREATE INDEX outbox_status_sent_at_idx ON outbox (status, sent_at);
