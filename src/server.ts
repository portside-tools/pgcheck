import { existsSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  diffSchema,
  formatSchemaDiffMarkdown,
  inspectSchema,
  testRlsQueries,
  verifyMigrations,
} from './harness.js';

function assertRootExists(rootDir: string): void {
  if (!existsSync(rootDir)) {
    throw new Error(`Repository root does not exist: ${rootDir}`);
  }
}

function errorResult(err: unknown) {
  const text = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text }],
  };
}

/**
 * Create a pgcheck MCP server bound to a default repository root.
 */
export function createPgcheckServer(defaultRoot = process.cwd()): McpServer {
  const server = new McpServer({
    name: 'pgcheck',
    version: '0.1.0',
  });

  server.registerTool(
    'verify_migrations',
    {
      title: 'Verify Migrations & Audit RLS',
      description:
        'Replay all discovered SQL migrations/schema in a fresh in-memory PGlite database (zero Docker) and audit RLS coverage across all public tables.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        migrationsDir: z
          .string()
          .optional()
          .describe('Optional explicit directory of .sql files.'),
        upTo: z
          .string()
          .optional()
          .describe('Optional migration filename prefix ceiling.'),
        supabaseStubs: z
          .boolean()
          .default(true)
          .describe('Bootstrap Supabase auth/storage roles and helper functions (default true).'),
      },
    },
    async ({ rootDir, migrationsDir, upTo, supabaseStubs }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const result = await verifyMigrations({
          rootDir: root,
          migrationsDir,
          upTo,
          supabaseStubs,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'inspect_schema',
    {
      title: 'Inspect Live Postgres Schema',
      description:
        'Replay repo SQL into in-memory PGlite and return live tables, columns, RLS flags, policies, and functions so you never guess column names or policies.',
      inputSchema: {
        table: z
          .string()
          .optional()
          .describe('Optional single table name to filter output.'),
        schema: z
          .string()
          .default('public')
          .describe('Target PostgreSQL schema (default "public").'),
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        migrationsDir: z
          .string()
          .optional()
          .describe('Optional explicit directory of .sql files.'),
      },
    },
    async ({ table, schema, rootDir, migrationsDir }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const result = await inspectSchema({
          rootDir: root,
          migrationsDir,
          table,
          schema,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'test_rls_query',
    {
      title: 'Test RLS & SQL Queries',
      description:
        'Spin up an in-memory PGlite DB with repo migrations, seed optional auth.users and SQL data, and execute queries as anon, authenticated (with userId/JWT), or service_role to prove RLS isolation.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        migrationsDir: z
          .string()
          .optional()
          .describe('Optional explicit directory of .sql files.'),
        users: z
          .array(
            z.object({
              id: z.string().describe('UUID for auth.users.id'),
              email: z.string().optional(),
              displayName: z.string().optional(),
              metadata: z.record(z.string(), z.unknown()).optional(),
              appMetadata: z.record(z.string(), z.unknown()).optional(),
            }),
          )
          .default([])
          .describe('Optional auth.users rows to seed before running seedSql and queries.'),
        seedSql: z
          .string()
          .optional()
          .describe('Optional raw SQL to seed test fixtures as superuser before running queries.'),
        seedFile: z
          .string()
          .optional()
          .describe('Optional path to a .sql seed file.'),
        queries: z
          .array(
            z.object({
              label: z.string().optional().describe('Human label for this query assertion.'),
              role: z.enum(['anon', 'authenticated', 'service_role']).default('authenticated'),
              userId: z.string().optional().describe('UUID for auth.uid() when role is authenticated.'),
              email: z.string().optional(),
              jwtClaims: z.record(z.string(), z.unknown()).optional(),
              sql: z.string().describe('SQL statement to execute inside the role transaction.'),
              params: z.array(z.unknown()).optional(),
            }),
          )
          .min(1)
          .describe('Ordered list of role-scoped queries to execute and report.'),
      },
    },
    async ({ rootDir, migrationsDir, users, seedSql, seedFile, queries }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const result = await testRlsQueries({
          rootDir: root,
          migrationsDir,
          users,
          seedSql,
          seedFile,
          queries,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'diff_schema',
    {
      title: 'Diff Schema Against Git Ref',
      description:
        'Compare the working-tree PostgreSQL schema against a base git ref (default "main") in PGlite and report added/dropped tables, column changes, RLS changes, policies, and functions.',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        baseRef: z
          .string()
          .default('main')
          .describe('Base git ref to compare against (default "main", falls back to "HEAD").'),
        schema: z
          .string()
          .default('public')
          .describe('Target PostgreSQL schema (default "public").'),
      },
    },
    async ({ rootDir, baseRef, schema }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const result = await diffSchema({
          rootDir: root,
          baseRef,
          schema,
        });
        return {
          content: [
            { type: 'text', text: formatSchemaDiffMarkdown(result) },
            { type: 'text', text: JSON.stringify(result, null, 2) },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
