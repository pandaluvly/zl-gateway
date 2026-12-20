-- Rollback: ALTER TABLE accounts DROP COLUMN directory_synced_at;
-- Mốc lần quét toàn bộ danh bạ thành công gần nhất.

ALTER TABLE accounts
ADD COLUMN directory_synced_at timestamptz;
