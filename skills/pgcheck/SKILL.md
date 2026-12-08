---
name: pgcheck
description: Verify Postgres/Supabase migrations, inspect live schema/RLS policies, and prove RLS isolation in-memory using PGlite (zero Docker).
---

# pgcheck Workflow

Use `pgcheck`'s MCP tools whenever a task touches SQL migrations, Supabase schemas, RLS policies, or database queries.

## 1. Before Editing SQL or Queries — Inspect Live Schema

- Call `inspect_schema` (optionally scoped to `table`) to read the actual columns, types, RLS flags, policies, and functions from replayed migrations.
- Never guess column names, nullability, or existing RLS policies from memory.

## 2. After Writing or Editing Migrations — Verify & Audit RLS

- Call `verify_migrations` to replay every migration in a fresh in-memory PGlite database (auto-discovers `supabase/migrations/`, `supabase/schema.sql`, `prisma/migrations/`, `drizzle/*.sql`, `migrations/`, and `db/migrations/`).
- Fix any SQL error before finishing.
- Check `warnings` for any new table missing `ENABLE ROW LEVEL SECURITY`, having 0 policies, `SECURITY DEFINER` functions missing an explicit `SET search_path`, or overly permissive RLS policies (`USING (true)` / `WITH CHECK (true)`).

## 3. When Adding or Changing RLS Policies — Prove Isolation

- Call `test_rls_query` with seeded `users` + `seedSql` and at least three actors:
  1. **Owner / authorized member** (`role: "authenticated"`, `userId: <owner>`) — confirms intended read/write succeeds.
  2. **Stranger** (`role: "authenticated"`, `userId: <other>`) — confirms cross-user read/write returns 0 rows or fails cleanly.
  3. **Anonymous** (`role: "anon"`) — confirms unauthenticated access is blocked unless intentionally public.

## 4. Before Opening a PR or Handing Off — Diff Schema & Check TypeScript Types

- Call `diff_schema` (default `baseRef: "main"`, `schema: "public"`) or run `pgcheck diff` to compare the working-tree schema against the base git branch in PGlite.
- Review added/dropped tables, column additions/drops/type or nullability changes, RLS enablement flips, policies, and functions before handing off.
- Call `check_types` (or run `pgcheck types --check`) to verify that generated Supabase-compatible TypeScript `Database` types match the live schema; pass `write: true` (or `pgcheck types --write`) to regenerate the types file cleanly.
