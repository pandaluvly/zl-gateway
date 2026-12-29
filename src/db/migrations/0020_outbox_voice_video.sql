-- Rollback: DELETE FROM outbox WHERE kind IN ('voice', 'video');
--           ALTER TABLE outbox DROP CONSTRAINT outbox_kind_check, ADD CONSTRAINT outbox_kind_check CHECK (kind IN ('message', 'sticker', 'card', 'link', 'forward'));
--           DELETE FROM schema_migrations WHERE version = '0020';
-- Gửi tin thoại và video có khung xem (spec 2026-12-29): thêm hai loại nháp `voice`, `video`. File vẫn ở outbox_files.

ALTER TABLE outbox DROP CONSTRAINT outbox_kind_check,
  ADD CONSTRAINT outbox_kind_check CHECK (kind IN ('message', 'sticker', 'card', 'link', 'forward', 'voice', 'video'));
