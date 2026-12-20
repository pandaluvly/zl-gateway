-- Rollback: DELETE FROM thread_tags WHERE source = 'membership'; DROP TABLE membership_tag_rules; ALTER TABLE thread_tags DROP CONSTRAINT thread_tags_source_check; ALTER TABLE thread_tags ADD CONSTRAINT thread_tags_source_check CHECK (source IN ('rule', 'manual')); DELETE FROM schema_migrations WHERE version = '0004';
-- Luật nhãn theo thành viên: chat riêng của người đang ở trong group mang `group_tag` được gắn `dm_tag` (source = 'membership').

CREATE TABLE membership_tag_rules (
  id bigserial PRIMARY KEY,
  group_tag text NOT NULL REFERENCES tags(name),
  dm_tag text NOT NULL REFERENCES tags(name),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_tag, dm_tag)
);

-- Tên mặc định Postgres đặt cho CHECK khai trong cột ở 0001_init.sql.
ALTER TABLE thread_tags DROP CONSTRAINT thread_tags_source_check;
ALTER TABLE thread_tags
  ADD CONSTRAINT thread_tags_source_check CHECK (source IN ('rule', 'manual', 'membership'));
