# Changelog

All notable changes to this project will be documented in this file.

## [0.4.1] - 2026-12-12

### Features

- implement v0.4.1 issues (#5-#13) (#15)
- compact MCP responses, row cap, and dynamic schema in verify report (#4)

### Bug Fixes

- **test:** use makeTempRepo helper in pgcheck.test.ts (#2)
- apply 0.4.x fixes, backfill changelog, and use CHANGELOG.md in release workflow

## [0.4.0] - 2026-12-08

### Features

- **TypeScript Database Typegen & Drift Detection (`pgcheck types` / `check_types`)**: Added `src/typegen.ts` (`generateDatabaseTypes`, `checkTypesDrift`, `mapPgTypeToTs`, `detectTypesFilePath`) to introspect live PGlite schema and emit deterministic, Supabase-compatible `Database` TypeScript interfaces (`Tables`, `Row`, `Insert`, `Update`, `Relationships`, `Functions`, and `Enums`).
  - **CLI**: Added `pgcheck types [--dir <path>] [--migrations <dir>] [--file <path>] [--schema <name>] [--write] [--check] [--json]` with `parseTypesArgs` and `formatTypesReport` (`[OK]` / `[DRIFT]` exit status handling).
  - **MCP**: Added the `check_types` tool accepting `rootDir`, `migrationsDir`, `filePath`, `schema` (default `"public"`), and `write` (default `false` for dry-run drift detection; `true` writes atomically).
  - **Auto-detection**: Automatically locates existing types files across `types/database.ts`, `src/types/database.ts`, `lib/database.types.ts`, and `src/lib/database.types.ts` when `--file` / `filePath` is omitted.

### Bug Fixes

- **`pgcheck verify` & `verify_migrations` schema/strict parity**: Added `--schema <name>` to `pgcheck verify` CLI and `schema` (default `"public"`) + `strict` (default `false`) parameters to the `verify_migrations` MCP tool so strict mode fails (`ok: false`) when security lint warnings are present.
- **Permissive `SELECT` policy check**: Extended the overly permissive RLS policy warning in `verifyMigrations` to flag `SELECT` policies granted to `public` in addition to `anon` when `USING (true)`.
- **`check_types` `migrationsDir` support**: Added `migrationsDir` parameter (with path confinement) to the `check_types` MCP tool.
- **Release workflow**: Updated `.github/workflows/release.yml` to extract release notes directly from `CHANGELOG.md`.

## [0.3.0] - 2026-12-08

### Features

- **RLS Security Lint Warnings**: Extended `verifyMigrations` in `src/harness.ts` to inspect `pg_proc` and `pg_policies` after migration replay and surface actionable warnings for:
  - `SECURITY DEFINER` functions in the target schema missing an explicit `SET search_path`.
  - Overly permissive RLS policies (`USING (true)` or `WITH CHECK (true)`) granting unrestricted `INSERT`/`UPDATE`/`DELETE`/`ALL` access to `anon`, `authenticated`, or `public`, or unrestricted `SELECT` access to `anon`.
- **Drizzle Auto-Discovery**: Added `drizzle/*.sql` (`drizzle-migrations`) to the SQL source discovery chain in `src/discover.ts` and `selectBaseSqlPaths` in `src/diff.ts` (checked after `prisma/migrations/` and before `migrations/` and `db/migrations/`).
- **Schema-Parameterized Verification**: Added `schema` option support to `verifyMigrations` so audits and security lints can target schemas beyond `public`.

## [0.2.0] - 2026-12-08

### Features

- **Git-Ref vs. Working-Tree Schema Diff (`pgcheck diff` / `diff_schema`)**: Added `src/diff.ts` (`diffSchema`, `formatSchemaDiffMarkdown`) to replay a base git ref (default `"main"`, falling back to `"HEAD"`) and the current working-tree SQL sources in separate PGlite instances and compute a structural diff.
  - Reports added/dropped tables, added/dropped/altered columns (type, nullability, default), RLS enabled/disabled changes, added/dropped/altered policies (`command`, `roles`, `using`, `withCheck`), and added/dropped/altered functions.
  - **CLI**: Added `pgcheck diff [--dir <path>] [--base <ref>] [--schema <name>] [--json]`.
  - **MCP**: Added the `diff_schema` tool returning structured diff JSON and formatted Markdown summary.
- **Tag-Triggered Release Workflow**: Added `.github/workflows/release.yml` for automated npm publishing and GitHub Releases on `v*` tags.

### Bug Fixes

- **Path Confinement & Input Validation**: Added `resolvePathInsideRoot` in `src/discover.ts` and `confineOptionalPath` in `src/server.ts` (including symlink resolution via `realpathSync` and `.sql` extension validation for `seedFile`) to prevent directory traversal in MCP tool inputs.
- **Role Allowlist & Isolate Mode**: Enforced role validation in `pgcheck query` (`--as anon|authenticated|service_role`) and added `isolate` mode to `testRlsQueries` / `test_rls_query` to roll back each query transaction so writes do not leak across test assertions.
- **CLI & Diff Hardening**: Fixed `takeValue` in `src/cli.ts` to allow leading-dash SQL values on `--sql`, refined `--up-to` prefix matching in `src/discover.ts`, synced MCP server version dynamically from `package.json`, and expanded `src/diff.ts` to capture full column, policy, and function diffs.
- **Encoding & Docs**: Restored clean UTF-8 encoding in `README.md` and `package.json`, updated repository/CI badge URLs for `portside-tools`, and added the pixel-art logo asset (`assets/pgcheck-pixel.svg`).

## [0.1.0] - 2026-12-08

### Features

- **Zero-Docker In-Memory PGlite Harness (`@saksia/pgcheck`)**: Created the core PostgreSQL/Supabase verification library (`src/harness.ts`, `src/types.ts`) powered by `@electric-sql/pglite` with Vitest helpers: `createPgcheckDb`, `verifyMigrations`, `inspectSchema`, `testRlsQueries`, `asAuthenticatedUser`, `asAnon`, `asServiceRole`, `seedAuthUser`, and `truncatePublicTables`.
- **SQL Source Auto-Discovery (`src/discover.ts`)**: Implemented deterministic discovery across explicit `sqlPaths`/`migrationsDir`, `supabase/migrations/*.sql`, `supabase/schema.sql`, `prisma/migrations/*/migration.sql`, `migrations/*.sql`, and `db/migrations/*.sql`, with `--up-to <prefix>` support.
- **Supabase-Compatible Bootstrap (`src/bootstrap.ts`)**: Provisioned `anon`, `authenticated`, and `service_role` (`BYPASSRLS`) roles, `auth.*` stubs (`auth.users`, `auth.uid()`, `auth.role()`, `auth.jwt()`, `auth.email()`), `storage.*` stubs (`storage.buckets`, `storage.objects`, `storage.foldername()`, `storage.filename()`, `storage.extension()`), built-in PGlite extensions (`uuid-ossp`, `pgcrypto`, `pg_trgm`, `citext`, `unaccent`, `moddatetime`), and pre-migration `ALTER DEFAULT PRIVILEGES`.
- **CLI (`src/cli.ts`, `src/index.ts`)**: Implemented `pgcheck verify`, `pgcheck inspect`, `pgcheck query`, and `pgcheck mcp` with human-readable and `--json` output formats plus `--strict` CI exit code support.
- **Stdio MCP Server (`src/server.ts`)**: Exposed `verify_migrations`, `inspect_schema`, and `test_rls_query` over `@modelcontextprotocol/sdk` stdio transport.
- **Agent Skill, Docs & CI**: Added `skills/pgcheck/SKILL.md`, Anchor governance files (`GLOSSARY.md`, `.anchor/invariants.md`, ADR `0001`), Vitest suite (`test/pgcheck.test.ts`), and `.github/workflows/ci.yml`.

[0.4.1]: https://github.com/portside-tools/pgcheck/compare/v0.4.0...v0.4.1
