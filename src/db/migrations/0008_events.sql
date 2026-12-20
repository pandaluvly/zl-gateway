-- Rollback: DROP TABLE api_events; ALTER TABLE webhooks DROP COLUMN events; ALTER TABLE api_keys DROP COLUMN can_read_events; ALTER TABLE api_keys DROP COLUMN can_emit_events; DELETE FROM schema_migrations WHERE version = '0008';
-- Sự kiện chung qua API (spec 2026-12-17 §2.1): job phát, bên ngoài kéo hoặc nhận qua webhook. Giữ 30 ngày.
-- Spec gọi bảng là `events`, nhưng tên đó đã có từ 0001 (sự kiện nhóm Zalo do listener ghi) nên đặt `api_events`.

-- Quyền phát và quyền đọc sự kiện; mặc định tắt cả hai, kể cả key --all.
ALTER TABLE api_keys ADD COLUMN can_emit_events boolean NOT NULL DEFAULT false;
ALTER TABLE api_keys ADD COLUMN can_read_events boolean NOT NULL DEFAULT false;

-- Loại sự kiện là danh sách đóng kiểm trong code (src/api/events.ts), không CHECK ở đây để thêm loại không cần migration.
CREATE TABLE api_events (
  id bigserial PRIMARY KEY,
  type text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL CHECK (source ~ '^[a-z0-9-]{1,40}$'),
  key_id bigint REFERENCES api_keys(id),
  -- Null: sự kiện không thuộc một chat (vd bản tin sáng).
  thread_id text REFERENCES threads(id),
  severity text NOT NULL CHECK (severity IN ('info', 'warn', 'urgent')),
  title text NOT NULL CHECK (char_length(title) <= 200),
  summary text CHECK (char_length(summary) <= 4000),
  msg_ids text[] NOT NULL DEFAULT '{}' CHECK (cardinality(msg_ids) <= 50),
  draft_id bigint REFERENCES outbox(id),
  data jsonb NOT NULL DEFAULT '{}',
  dedupe_key text,
  -- Job chạy lại với cùng dedupe_key không tạo sự kiện trùng. dedupe_key null thì không xét trùng.
  -- Xét trong từng key: key này không đụng được (hay dò ra) sự kiện của key khác.
  UNIQUE (key_id, source, dedupe_key)
);

CREATE INDEX api_events_created_at_idx ON api_events (created_at);
CREATE INDEX api_events_thread_id_id_idx ON api_events (thread_id, id DESC);

-- Webhook cũ giữ hành vi cũ: chỉ nhận message.created.
ALTER TABLE webhooks ADD COLUMN events text[] NOT NULL DEFAULT '{message.created}';
