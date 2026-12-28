-- Rollback: UPDATE zalo_actions SET status = 'rejected' WHERE status = 'waiting_confirm'; DELETE FROM action_confirmations WHERE channel = 'webhook'; ALTER TABLE action_confirmations DROP CONSTRAINT action_confirmations_channel_check, DROP CONSTRAINT action_confirmations_check; ALTER TABLE action_confirmations ADD CONSTRAINT action_confirmations_channel_check CHECK (channel IN ('cli', 'telegram')), ADD CONSTRAINT action_confirmations_check CHECK ((channel = 'telegram') = (nonce_hash IS NOT NULL)); DELETE FROM schema_migrations WHERE version = '0017';
-- Kênh xác nhận `webhook` (spec 2026-12-28 kênh xác nhận tự chọn): cũng có mã dùng một lần như Telegram, chỉ lưu băm.
-- `message_id` của kênh này là chính `id` của yêu cầu, chỉ để đánh dấu câu hỏi đã tới nơi.

ALTER TABLE action_confirmations DROP CONSTRAINT action_confirmations_channel_check, DROP CONSTRAINT action_confirmations_check;
ALTER TABLE action_confirmations
  ADD CONSTRAINT action_confirmations_channel_check CHECK (channel IN ('cli', 'telegram', 'webhook')),
  ADD CONSTRAINT action_confirmations_check CHECK ((channel = 'cli') = (nonce_hash IS NULL));
