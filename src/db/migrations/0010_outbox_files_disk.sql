-- Rollback: ALTER TABLE outbox_files DROP CONSTRAINT outbox_files_disk_no_data, DROP COLUMN purged_at, DROP COLUMN on_disk;
--           DELETE FROM schema_migrations WHERE version = '0010';
-- Byte tệp kèm có thể nằm trên đĩa (spec 2026-12-21 §2.2): `on_disk` thì byte ở OUTBOX_FILES_DIR/<id>, `data` luôn NULL.
-- `purged_at`: lúc byte bị dọn (cả hai nơi). Dòng cũ (`on_disk` = false) giữ nguyên, không chuyển một lượt.
-- Chỉ thêm cột, không xoá gì.

ALTER TABLE outbox_files ADD COLUMN on_disk boolean NOT NULL DEFAULT false;
ALTER TABLE outbox_files ADD COLUMN purged_at timestamptz;
ALTER TABLE outbox_files ADD CONSTRAINT outbox_files_disk_no_data CHECK (NOT on_disk OR data IS NULL);
