# Use In-Memory PGlite and Pre-Migration Default Privileges

- **Status**: accepted

`pgcheck` replays migrations inside an in-memory `@electric-sql/pglite` WASM PostgreSQL instance rather than requiring Docker or a running Supabase local stack so CLI checks, Vitest suites, and MCP tool calls stay self-contained and fast on Windows and CI. Supabase's default `public` table and sequence grants for `anon`, `authenticated`, and `service_role` are applied via `ALTER DEFAULT PRIVILEGES` in `src/bootstrap.ts` *before* migrations execute so RLS remains the access boundary while preserving any explicit `REVOKE` statements inside repo migrations.
