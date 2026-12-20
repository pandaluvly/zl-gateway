-- Rollback: only on a disposable database, run `DROP SCHEMA public CASCADE; CREATE SCHEMA public;`.
-- This migration has no automated down migration.

CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE FUNCTION f_unaccent(input text)
RETURNS text
LANGUAGE sql
IMMUTABLE
RETURN unaccent('unaccent', input);

CREATE TABLE accounts (
  id bigserial PRIMARY KEY,
  zalo_uid text UNIQUE,
  display_name text,
  session_ciphertext bytea,
  session_iv bytea,
  session_tag bytea,
  status text NOT NULL DEFAULT 'need_qr' CHECK (status IN ('active', 'need_qr', 'stopped')),
  last_connected_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE threads (
  id text PRIMARY KEY,
  account_id bigint NOT NULL REFERENCES accounts(id),
  type text NOT NULL CHECK (type IN ('group', 'user')),
  name text,
  creator_uid text,
  zalo_created_at timestamptz,
  member_count integer,
  last_message_at timestamptz,
  info_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX threads_account_id_last_message_at_idx ON threads (account_id, last_message_at DESC);

CREATE TABLE tags (
  name text PRIMARY KEY CHECK (name ~ '^[a-z0-9-]+$'),
  description text
);

CREATE TABLE thread_tags (
  thread_id text NOT NULL REFERENCES threads(id),
  tag text NOT NULL REFERENCES tags(name),
  source text NOT NULL CHECK (source IN ('rule', 'manual')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, tag)
);

CREATE TABLE tag_rules (
  id bigserial PRIMARY KEY,
  tag text NOT NULL REFERENCES tags(name),
  name_regex text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE people (
  uid text PRIMARY KEY,
  display_name text,
  zalo_name text,
  first_seen_at timestamptz,
  last_seen_at timestamptz
);

CREATE TABLE people_aliases (
  id bigserial PRIMARY KEY,
  uid text NOT NULL REFERENCES people(uid),
  alias text NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE members (
  thread_id text NOT NULL REFERENCES threads(id),
  uid text NOT NULL REFERENCES people(uid),
  role text NOT NULL CHECK (role IN ('creator', 'admin', 'member')),
  joined_at timestamptz,
  left_at timestamptz,
  PRIMARY KEY (thread_id, uid)
);

CREATE TABLE messages (
  id bigserial PRIMARY KEY,
  msg_id text UNIQUE NOT NULL,
  cli_msg_id text,
  thread_id text NOT NULL REFERENCES threads(id),
  sender_uid text,
  sender_name text,
  ts timestamptz NOT NULL,
  msg_type text,
  text text,
  attachment jsonb,
  raw jsonb NOT NULL,
  recalled_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', f_unaccent(coalesce(text, '') || ' ' || coalesce(sender_name, '')))
  ) STORED
);

CREATE INDEX messages_search_idx ON messages USING gin (search);
CREATE INDEX messages_thread_id_ts_id_idx ON messages (thread_id, ts, id);
CREATE INDEX messages_ts_id_idx ON messages (ts, id);

CREATE TABLE events (
  id bigserial PRIMARY KEY,
  thread_id text REFERENCES threads(id),
  type text NOT NULL,
  actor_uid text,
  target_uids text[],
  payload jsonb,
  ts timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX events_thread_id_ts_idx ON events (thread_id, ts);

CREATE TABLE api_keys (
  id bigserial PRIMARY KEY,
  name text UNIQUE NOT NULL,
  key_hash text UNIQUE NOT NULL,
  scope_all boolean NOT NULL DEFAULT false,
  scope_tags text[] NOT NULL DEFAULT '{}',
  scope_thread_ids text[] NOT NULL DEFAULT '{}',
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  CHECK (scope_all OR cardinality(scope_tags) > 0 OR cardinality(scope_thread_ids) > 0)
);

CREATE TABLE access_log (
  id bigserial PRIMARY KEY,
  ts timestamptz NOT NULL DEFAULT now(),
  key_id bigint REFERENCES api_keys(id),
  method text,
  path text,
  thread_id text,
  status integer,
  rows_returned integer,
  ip inet
);

CREATE INDEX access_log_ts_idx ON access_log (ts);
CREATE INDEX access_log_key_id_ts_idx ON access_log (key_id, ts);

CREATE TABLE webhooks (
  id bigserial PRIMARY KEY,
  key_id bigint NOT NULL REFERENCES api_keys(id),
  url text NOT NULL,
  thread_filter jsonb,
  secret_ciphertext bytea,
  secret_iv bytea,
  secret_tag bytea,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_delivery_at timestamptz,
  last_status integer
);

CREATE TABLE outbox (
  id bigserial PRIMARY KEY,
  thread_id text NOT NULL REFERENCES threads(id),
  text text NOT NULL,
  source text NOT NULL CHECK (source IN ('manual', 'auto_rule', 'llm')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'sent', 'rejected', 'failed')),
  created_by text,
  approved_by text,
  approved_at timestamptz,
  sent_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auto_reply_rules (
  id bigserial PRIMARY KEY,
  thread_id text REFERENCES threads(id),
  name_regex text,
  condition jsonb,
  reply_template text,
  active boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Nhãn và luật gán nhãn do chủ hộp thư tự tạo (lệnh tag:add, tag:rule), migration không tạo sẵn.

