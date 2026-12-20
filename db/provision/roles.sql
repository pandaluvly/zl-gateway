-- Provision PostgreSQL roles for zl-gateway.
--
-- Run this file while connected to the `zalo_gateway` database so its schema
-- grants apply to the intended database. It deliberately has two invocations:
--
-- Step A, before migrations (as a PostgreSQL administrator):
--   psql -d zalo_gateway -v provision_before_migrations=true -f db/provision/roles.sql
--   \password zalo_gateway
--
-- Then run `pnpm migrate` with DATABASE_URL authenticated as `zalo_gateway`.
--
-- Step B, after migrations (again as a PostgreSQL administrator):
--   psql -d zalo_gateway -v provision_after_migrations=true -f db/provision/roles.sql
--
-- No password is stored in this file. Set it interactively with \password as
-- shown above; do not put it in shell history or source control.

\if :{?provision_before_migrations}
  -- Step A: the application owns the database and therefore the tables it migrates.
  CREATE ROLE zalo_gateway LOGIN;
  CREATE ROLE zalo_gateway_ro LOGIN;

  ALTER DATABASE zalo_gateway OWNER TO zalo_gateway;
  GRANT USAGE, CREATE ON SCHEMA public TO zalo_gateway;
\elif :{?provision_after_migrations}
  -- Step B: run only after `pnpm migrate` has created the public tables.
  GRANT USAGE ON SCHEMA public TO zalo_gateway_ro;
  GRANT SELECT ON ALL TABLES IN SCHEMA public TO zalo_gateway_ro;
  REVOKE SELECT ON TABLE accounts, webhooks FROM zalo_gateway_ro;

  -- Existing session and webhook-secret tables stay unreadable to the MCP role.
  -- Future sensitive tables must explicitly revoke this default privilege.
  ALTER DEFAULT PRIVILEGES FOR ROLE zalo_gateway IN SCHEMA public
    GRANT SELECT ON TABLES TO zalo_gateway_ro;
\else
  \echo 'Set -v provision_before_migrations=true (Step A) or -v provision_after_migrations=true (Step B).'
  \quit
\endif
