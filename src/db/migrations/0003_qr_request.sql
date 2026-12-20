-- Rollback: ALTER TABLE accounts DROP COLUMN qr_requested_at;
-- Cờ do `login:qr` đặt để daemon đang giữ khoá Zalo tự chạy đăng nhập QR.

ALTER TABLE accounts
ADD COLUMN qr_requested_at timestamptz;
