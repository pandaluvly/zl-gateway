-- Rollback: DROP TABLE zalo_actions; DELETE FROM schema_migrations WHERE version = '0013';
-- Hàng chờ thao tác thường (spec 2026-12-22 Phần B, B3): poll, nhắc hẹn, ghi chú, cảm xúc, thu hồi, ghim, tắt báo, lưu trữ, tin nhắn nhanh.
-- Giống outbox: app tạo nháp thao tác, người bấm chạy (`confirm: true`), gateway mới gọi Zalo, đúng một lần.
-- `thread_id` rỗng: thao tác của cả tài khoản (tin nhắn nhanh), chỉ key phạm vi tất cả.
-- `target`: nhắc hẹn, ghi chú, lựa chọn poll mà thao tác trỏ tới, đọc từ Zalo lúc tạo nháp; lúc chạy phải còn khớp.
-- `params`: tham số đã kiểm theo từng loại (src/actions/catalog.ts). `result`: Zalo trả gì (cắt khi quá dài).

CREATE TABLE zalo_actions (
  id bigserial PRIMARY KEY,
  thread_id text REFERENCES threads(id),
  action text NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  params jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object'),
  target jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'done', 'failed', 'rejected')),
  created_by text,
  approved_by text,
  approved_at timestamptz,
  done_at timestamptz,
  result jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX zalo_actions_created_idx ON zalo_actions (created_at DESC, id DESC);
CREATE INDEX zalo_actions_draft_idx ON zalo_actions (created_by) WHERE status = 'draft';
CREATE INDEX zalo_actions_approved_idx ON zalo_actions (approved_at) WHERE approved_at IS NOT NULL;
