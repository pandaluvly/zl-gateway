-- Rollback: UPDATE zalo_actions SET status = 'rejected' WHERE status = 'waiting_confirm'; DROP TABLE action_confirmations; DROP INDEX zalo_actions_waiting_idx; ALTER TABLE zalo_actions DROP CONSTRAINT zalo_actions_status_check; ALTER TABLE zalo_actions ADD CONSTRAINT zalo_actions_status_check CHECK (status IN ('draft', 'approved', 'done', 'failed', 'rejected')); ALTER TABLE api_keys DROP COLUMN can_manage; DELETE FROM schema_migrations WHERE version = '0015';
-- Xác nhận việc nặng (spec 2026-12-23 xác nhận việc nặng): app xin chạy, chủ tài khoản đồng ý ở kênh riêng, gateway mới gọi Zalo.
-- `nonce_hash`: băm của mã dùng một lần nằm trong nút Telegram; mã gốc không lưu. Kênh `cli` không có mã: ai vào được database mới gõ được lệnh.
-- `params_hash`: băm nội dung thao tác lúc xin, so lại lúc chạy. `summary`: đúng câu chủ tài khoản đã đọc.
-- `outcome`: câu báo kết quả; `settled_at`: lúc tin Telegram được đổi thành kết quả (gateway sập hay Telegram hỏng thì lượt sau làm nốt, giãn dần, tối đa 8 lần).

ALTER TABLE api_keys ADD COLUMN can_manage boolean NOT NULL DEFAULT false;

ALTER TABLE zalo_actions DROP CONSTRAINT zalo_actions_status_check;
ALTER TABLE zalo_actions ADD CONSTRAINT zalo_actions_status_check
  CHECK (status IN ('draft', 'waiting_confirm', 'approved', 'done', 'failed', 'rejected'));

CREATE TABLE action_confirmations (
  id bigserial PRIMARY KEY,
  action_id bigint NOT NULL REFERENCES zalo_actions(id) ON DELETE CASCADE,
  key_id bigint NOT NULL REFERENCES api_keys(id),
  channel text NOT NULL CHECK (channel IN ('cli', 'telegram')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'used', 'declined', 'expired', 'cancelled', 'undelivered')),
  nonce_hash text UNIQUE,
  params_hash text NOT NULL,
  summary text NOT NULL,
  message_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  answered_at timestamptz,
  used_at timestamptz,
  outcome text,
  settled_at timestamptz,
  settle_attempts integer NOT NULL DEFAULT 0,
  settle_after timestamptz,
  CHECK ((channel = 'telegram') = (nonce_hash IS NOT NULL))
);

-- Mỗi thao tác chỉ có một yêu cầu đang sống.
CREATE UNIQUE INDEX action_confirmations_open_idx ON action_confirmations (action_id) WHERE status IN ('pending', 'approved');
CREATE INDEX action_confirmations_created_idx ON action_confirmations (created_at);
CREATE INDEX zalo_actions_waiting_idx ON zalo_actions (id) WHERE status = 'waiting_confirm';
