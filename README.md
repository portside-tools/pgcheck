# @saksia/pgcheck

Zero-Docker, in-memory PGlite harness, CLI, and MCP server for verifying Postgres & Supabase migrations, inspecting live schema, and proving RLS policies.

## Features

- **Auto-discovers SQL sources** without config: `supabase/migrations/*.sql`, `supabase/schema.sql`, `prisma/migrations/*/migration.sql`, `migrations/*.sql`, or explicit paths.
- **Supabase-compatible bootstrap**: stubs `anon`, `authenticated`, and `service_role`, `auth.users`, `auth.uid()`, `auth.role()`, `auth.jwt()`, `auth.email()`, `storage.buckets`, `storage.objects`, and `ALTER DEFAULT PRIVILEGES` *before* migrations run (preserving explicit `REVOKE` statements).
- **MCP server (agent-first)**: exposes `verify_migrations`, `inspect_schema`, and `test_rls_query` over stdio.
- **Reusable Vitest/Node library**: import `createPgcheckDb`, `seedAuthUser`, `asAuthenticatedUser`, `asAnon`, `asServiceRole`, and `truncatePublicTables` directly in your test suites.

## CLI Usage

```bash
# Replay migrations and audit RLS coverage
pgcheck verify [--dir <path>] [--strict] [--json]

# Inspect live tables, columns, RLS policies, and functions
pgcheck inspect [--dir <path>] [--table <name>] [--json]

# Run a role-scoped SQL query against replayed migrations
pgcheck query --sql "SELECT * FROM public.notes" --as anon

# Start the MCP server over stdio
pgcheck mcp
```

## Library Usage (Vitest)

```ts
import {
  asAnon,
  asAuthenticatedUser,
  createPgcheckDb,
  seedAuthUser,
  truncatePublicTables,
} from '@saksia/pgcheck';

const { db } = await createPgcheckDb();
await seedAuthUser(db, { id: USER_A, email: 'a@example.com', displayName: 'Alice' });

const rows = await asAuthenticatedUser(db, USER_A, (tx) =>
  tx.query('SELECT * FROM public.notes'),
);
```

## MCP Configuration

```json
{
  "mcpServers": {
    "pgcheck": {
      "command": "npx",
      "args": ["-y", "@saksia/pgcheck"]
    }
  }
}
```
