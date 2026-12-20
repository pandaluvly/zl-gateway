-- Rollback: DROP TABLE tasks; ALTER TABLE api_keys DROP COLUMN can_write_tasks; DELETE FROM schema_migrations WHERE version = '0005';
-- Việc cần theo dõi và hẹn có giờ, do Claude viết lại (không nguyên văn tin), kèm quyền `tasks` trên key.

CREATE TABLE tasks (
  id bigserial PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id),
  kind text NOT NULL CHECK (kind IN ('task', 'event')),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 200),
  due_date date,
  event_start timestamptz,
  event_end timestamptz,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'snoozed', 'dismissed')),
  snooze_until date,
  done_by text CHECK (done_by IN ('panda', 'auto')),
  calendar_event_id text,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  UNIQUE (thread_id, fingerprint),
  CHECK (kind <> 'event' OR event_start IS NOT NULL),
  CHECK (event_end IS NULL OR (event_start IS NOT NULL AND event_end >= event_start)),
  CHECK (status <> 'snoozed' OR snooze_until IS NOT NULL)
);

CREATE INDEX tasks_status_idx ON tasks (status);
CREATE INDEX tasks_thread_id_idx ON tasks (thread_id);

-- Mặc định không có quyền ghi: key cũ vẫn chỉ đọc tin.
ALTER TABLE api_keys ADD COLUMN can_write_tasks boolean NOT NULL DEFAULT false;
