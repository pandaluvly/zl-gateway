-- Rollback: ALTER TABLE accounts DROP COLUMN missed_since; DELETE FROM schema_migrations WHERE version = '0018';
-- Lấy bù tin lỡ (spec 2026-12-29): tin cuối đã lưu trước khoảng lỡ. NULL: không còn gì phải lấy bù.
-- Nằm trong database để gateway khởi động lại giữa chừng vẫn biết phải lấy từ đâu.

ALTER TABLE accounts ADD COLUMN missed_since timestamptz;
