-- Rollback: ALTER TABLE people DROP COLUMN contact_name, DROP COLUMN profile_synced_at;
--           DELETE FROM schema_migrations WHERE version = '0021';
-- Tên trong danh bạ (spec 2026-12-30): `contact_name` là tên chủ tài khoản lưu hay đặt gợi nhớ, null khi giống tên Zalo.
-- `profile_synced_at`: lần cuối hỏi Zalo về người này, để đồng bộ dở dang chạy tiếp được. Hai cột đều cho phép trống.

ALTER TABLE people ADD COLUMN contact_name text, ADD COLUMN profile_synced_at timestamptz;

-- Bản cũ ghi tên chủ tài khoản lưu vào display_name, key phạm vi hẹp đọc được. Chuyển sang cột riêng.
UPDATE people SET contact_name = display_name, display_name = zalo_name WHERE zalo_name IS NOT NULL AND display_name IS DISTINCT FROM zalo_name;
