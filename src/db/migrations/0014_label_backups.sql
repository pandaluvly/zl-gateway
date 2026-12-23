-- Rollback: DROP TABLE label_backups; DELETE FROM schema_migrations WHERE version = '0014';
-- Bản lưu cả bộ nhãn Zalo ngay trước mỗi lần gateway ghi đè (spec 2026-12-23 §3), giữ 30 ngày. Không route nào trả bảng này ra.

CREATE TABLE label_backups (
  id bigserial PRIMARY KEY,
  action_id bigint NOT NULL REFERENCES zalo_actions(id) ON DELETE CASCADE,
  label_data jsonb NOT NULL,
  version bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX label_backups_created_idx ON label_backups (created_at);
