# pgcheck

pgcheck provides a zero-Docker, in-memory PGlite harness, CLI, and MCP server for verifying Postgres and Supabase migrations, schema, and RLS policies.

## Language

**SQL Source**:
The ordered set of `.sql` migration or schema files discovered in a repository (`supabase/migrations/`, `supabase/schema.sql`, `prisma/migrations/`, or explicit paths).
_Avoid_: Migration bundle, schema dump

**Bootstrap**:
The pre-migration SQL setup (`SUPABASE_BOOTSTRAP_SQL`) that creates Supabase roles, `auth`/`storage` stubs, and `ALTER DEFAULT PRIVILEGES` before repo SQL runs.
_Avoid_: Shim, mock DB

**RLS Audit**:
The post-migration check over `pg_class` and `pg_policies` reporting whether each `public` table has Row Level Security enabled and how many policies protect it.
_Avoid_: Security scan, policy lint

**Role Transaction**:
A `db.transaction()` block that runs `SET LOCAL ROLE` and sets `request.jwt.claim.*` config values so queries execute under `anon`, `authenticated`, or `service_role` with RLS enforced.
_Avoid_: Impersonation session, auth context
