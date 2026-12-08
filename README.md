<p align="center">
  <img src="assets/pgcheck-pixel.svg" alt="pgcheck" width="112" height="112" />
</p>

# pgcheck — Zero-Docker Postgres & Supabase Verifier for AI Coding Agents

[![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat&logo=node.js&logoColor=white)](https://nodejs.org/)
[![PGlite](https://img.shields.io/badge/PGlite-0.6-336791?style=flat&logo=postgresql&logoColor=white)](https://pglite.dev/)
[![MCP SDK](https://img.shields.io/badge/MCP-SDK_1.32-111111?style=flat&logo=modelcontextprotocol&logoColor=white)](https://modelcontextprotocol.io/)
[![Zod](https://img.shields.io/badge/Zod-4.6-3E67B1?style=flat&logo=zod&logoColor=white)](https://zod.dev/)
[![Vitest](https://img.shields.io/badge/Vitest-5.1-6E9F18?style=flat&logo=vitest&logoColor=white)](https://vitest.dev/)
[![GitHub Actions](https://img.shields.io/badge/CI-GitHub_Actions-2088FF?style=flat&logo=githubactions&logoColor=white)](https://github.com/portside-tools/pgcheck/actions)
[![Agent-Agnostic](https://img.shields.io/badge/Agents-Antigravity_%7C_Claude_%7C_Cursor-6C47FF?style=flat)](https://modelcontextprotocol.io/)

An agent-agnostic **in-memory PGlite harness, CLI, MCP server, and Skill bundle** for verifying PostgreSQL & Supabase migrations, inspecting live schema, and proving Row Level Security (RLS) isolation — with **zero Docker**.

Powered by `@electric-sql/pglite` (WASM PostgreSQL), `pgcheck` auto-discovers your repository's **SQL Source**, runs a Supabase-compatible **Bootstrap**, replays every migration in-memory, runs an **RLS Audit**, and lets both humans and AI agents execute **Role Transactions** (`anon`, `authenticated`, `service_role`) across **Antigravity**, **Claude Code**, **Cursor**, Vitest, and CI.

---

## Why It Exists

When building Postgres/Supabase apps with AI coding agents:
- Agents guess column names, nullability, or existing RLS policies from stale context.
- Broken migration ordering or missing `ENABLE ROW LEVEL SECURITY` slips past typecheck and unit tests.
- Spinning up Docker + `supabase start` just to verify a migration or test one RLS policy is slow and fragile—especially on Windows and CI.

`pgcheck` gives agents and Vitest suites a real, isolated PostgreSQL engine in memory so migrations and RLS isolation are proven before code is ever handed off.

---

## Core Design

- **Zero-Config SQL Source Discovery**: Automatically detects SQL files in order:
  1. Explicit `--migrations` / `sqlPaths`
  2. `supabase/migrations/*.sql`
  3. `supabase/schema.sql`
  4. `prisma/migrations/*/migration.sql`
  5. `drizzle/*.sql`
  6. `migrations/*.sql` or `db/migrations/*.sql`
- **Supabase-Compatible Bootstrap**: Before repo SQL runs, `SUPABASE_BOOTSTRAP_SQL` sets up:
  - Roles: `anon`, `authenticated`, and `service_role` (`BYPASSRLS`)
  - Auth stubs: `auth.users`, `auth.uid()`, `auth.role()`, `auth.jwt()`, `auth.email()`
  - Storage stubs: `storage.buckets`, `storage.objects`, `storage.foldername()`, `storage.filename()`, `storage.extension()`
  - Built-in PGlite contrib extensions: `uuid-ossp`, `pgcrypto`, `pg_trgm`, `citext`, `unaccent`, `moddatetime`
  - `ALTER DEFAULT PRIVILEGES` applied **before** migrations so RLS is the access boundary while preserving any explicit `REVOKE` statements in your migrations.
- **RLS Audit & Migration Security Warnings**: Inspects `pg_class`, `pg_policies`, and `pg_proc` after replay and flags:
  - Tables missing `ENABLE ROW LEVEL SECURITY` or having 0 policies
  - `SECURITY DEFINER` functions missing an explicit `SET search_path`
  - Overly permissive RLS policies (`USING (true)` / `WITH CHECK (true)`) granting unrestricted write/ALL access to `anon`/`authenticated`/`public` or unrestricted `SELECT` to `anon`
- **Role Transactions**: Executes SQL inside `db.transaction()` with `SET LOCAL ROLE` and `request.jwt.claim.*` settings to prove owner vs. stranger vs. `anon` isolation.

---

## MCP Tools (Agent-First Loop)

| Tool | When to Call | What It Returns |
|---|---|---|
| `inspect_schema` | **Before** editing SQL, RLS, or DB queries | Live tables, columns, nullability, defaults, RLS flags, policies (`USING` / `WITH CHECK`), and functions |
| `verify_migrations` | **After** adding or editing SQL migrations | Per-file pass/fail with exact Postgres error details + full **RLS Audit** & warnings |
| `test_rls_query` | **After** adding or changing RLS policies | Executes multi-actor **Role Transactions** (`anon`, `authenticated` with `userId`/JWT, `service_role`) against seeded `auth.users` & fixture SQL |
| `diff_schema` | **Before** opening a PR or handing off schema changes | Structural PGlite diff between a base git ref (default `main`) and the working tree: added/dropped tables, column/RLS/policy changes, and functions |
| `check_types` | **After** schema changes or in CI | Generates Supabase-compatible TypeScript `Database` types from live PGlite schema and reports drift (or writes the types file atomically when `write: true`) |

---

## CLI Usage

```bash
# Replay all discovered migrations and run the RLS Audit
pgcheck verify [--dir <path>] [--migrations <dir>] [--up-to <prefix>] [--strict] [--json]

# Inspect live tables, columns, RLS policies, and functions
pgcheck inspect [--dir <path>] [--table <name>] [--schema <name>] [--json]

# Run a one-shot Role Transaction against replayed migrations
pgcheck query --sql "SELECT * FROM public.notes" --as anon [--seed <file>] [--dir <path>] [--json]

# Diff the working-tree schema against a base git ref (default: main)
pgcheck diff [--dir <path>] [--base <ref>] [--schema <name>] [--json]

# Generate or verify Supabase-compatible TypeScript Database types from live schema
pgcheck types [--dir <path>] [--file <path>] [--schema <name>] [--write] [--check] [--json]

# Start the MCP server over stdio
pgcheck mcp
```

Example `pgcheck verify` output:

```text
pgcheck verify (supabase-migrations) — 2/2 SQL files applied
  [OK]   supabase/migrations/20260718073011_create_nsc_schema.sql (79ms)
  [OK]   supabase/migrations/20260721150000_auto_create_user_profile.sql (123ms)

RLS Audit (public schema):
  [RLS OFF] public.attendance (0 policies)
  [RLS OFF] public.events (0 policies)
  [RLS ON ] public.profiles (3 policies)

Warnings:
  ! Table public.attendance does NOT have RLS enabled.
  ! Table public.events does NOT have RLS enabled.
```

Use `--strict` in CI to exit with code `1` whenever any `public` table has an RLS warning.

---

## Library Usage (Vitest)

Import the harness directly in your test suites—no copy-pasted PGlite boilerplate per repo:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  asAnon,
  asAuthenticatedUser,
  createPgcheckDb,
  seedAuthUser,
  truncatePublicTables,
  type PGlite,
} from '@saksia/pgcheck';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

describe('notes RLS', () => {
  let db: PGlite;

  beforeAll(async () => {
    ({ db } = await createPgcheckDb());
  }, 30_000);

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await truncatePublicTables(db);
    await seedAuthUser(db, { id: ALICE, email: 'alice@example.com', displayName: 'Alice' });
    await seedAuthUser(db, { id: BOB, email: 'bob@example.com', displayName: 'Bob' });
  });

  it('isolates private rows between authenticated users and anon', async () => {
    await asAuthenticatedUser(db, ALICE, (tx) =>
      tx.query('INSERT INTO public.notes (user_id, body) VALUES ($1::uuid, $2)', [ALICE, 'secret']),
    );

    const bobRead = await asAuthenticatedUser(db, BOB, (tx) =>
      tx.query('SELECT * FROM public.notes'),
    );
    const anonRead = await asAnon(db, (tx) => tx.query('SELECT * FROM public.notes'));

    expect(bobRead.rows).toEqual([]);
    expect(anonRead.rows).toEqual([]);
  });
});
```

---

## Setup

### 1. Run via `npx` or Build Locally

```bash
npx @saksia/pgcheck verify
```

Or from source:

```bash
npm install
npm run build
npm link
pgcheck verify
```

### 2. Register MCP Server

Add `"pgcheck"` to your MCP client config (e.g., `~/.gemini/config/mcp_config.json`, Claude Code, or Cursor):

```json
{
  "mcpServers": {
    "pgcheck": {
      "command": "node",
      "args": ["/absolute/path/to/pgcheck/dist/index.js"]
    }
  }
}
```

### 3. Make Schema & RLS Verification Automatic

Add this snippet to your project's `AGENTS.md` / `CLAUDE.md` or global `GEMINI.md`:

```markdown
## pgcheck

In repositories containing `supabase/migrations/`, `supabase/schema.sql`, or `prisma/migrations/` when touching SQL, RLS policies, or database queries:
1. Before editing, call pgcheck's `inspect_schema` MCP tool for the target table(s).
2. After editing SQL or RLS policies, call pgcheck's `verify_migrations` MCP tool (and `test_rls_query` when changing RLS) before finishing.
```

---

## Architecture

1. **SQL Source Discovery** (`src/discover.ts`): Resolves `supabase/migrations/`, `supabase/schema.sql`, `prisma/migrations/`, `drizzle/`, `migrations/`, or explicit paths in deterministic order.
2. **Supabase Bootstrap** (`src/bootstrap.ts`): Provisions `anon`/`authenticated`/`service_role`, `auth.*`, `storage.*`, and pre-migration `ALTER DEFAULT PRIVILEGES`.
3. **PGlite Harness** (`src/harness.ts`): Public library API (`createPgcheckDb`, `verifyMigrations`, `inspectSchema`, `testRlsQueries`, `diffSchema`, `formatSchemaDiffMarkdown`, `generateDatabaseTypes`, `checkTypesDrift`, `mapPgTypeToTs`, `asAuthenticatedUser`, `asAnon`, `asServiceRole`, `truncatePublicTables`).
4. **Schema Diff Engine** (`src/diff.ts`): Replays the base git ref and working-tree SQL Sources in PGlite and computes structural table, column, RLS, policy, and function diffs.
5. **TypeScript Typegen & Drift Engine** (`src/typegen.ts`): Emits deterministic Supabase-compatible `Database` TypeScript interfaces from live PGlite schema and detects or writes type file updates atomically.
6. **MCP Server** (`src/server.ts` via `src/index.ts`): Exposes `verify_migrations`, `inspect_schema`, `test_rls_query`, `diff_schema`, and `check_types` over stdio.
7. **CLI & Agent Skill** (`src/cli.ts`, `skills/pgcheck/SKILL.md`): Human-readable and `--json` reports for terminal and CI use.
