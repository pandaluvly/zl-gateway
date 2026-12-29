-- Rollback: DROP TABLE action_files; DELETE FROM schema_migrations WHERE version = '0019';
-- Ảnh của việc đổi ảnh đại diện, ảnh nhóm (spec 2026-12-29 đổi ảnh, thẻ ngân hàng). Mỗi thao tác một ảnh JPEG.
-- Băm của ảnh nằm trong `zalo_actions.target`, tức trong thứ chủ tài khoản đồng ý. Dòng bị xoá sau khi thao tác ngã ngũ.

CREATE TABLE action_files (
  action_id bigint PRIMARY KEY REFERENCES zalo_actions(id) ON DELETE CASCADE,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  data bytea NOT NULL CHECK (octet_length(data) > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
