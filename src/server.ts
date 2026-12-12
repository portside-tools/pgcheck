import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { resolvePathInsideRoot } from './discover.js';
import {
  checkTypesDrift,
  diffSchema,
  inspectSchema,
  testRlsQueries,
  verifyMigrations,
} from './harness.js';

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const SERVER_VERSION = readPackageVersion();

const PROJECT_ROOT_MARKERS = [
  '.git',
  'package.json',
  'supabase',
  'prisma',
  'drizzle',
  'migrations',
  'db',
] as const;

function assertRootExists(rootDir: string): void {
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`Repository root is not an existing directory: ${rootDir}`);
  }
  const hasMarker = PROJECT_ROOT_MARKERS.some((marker) =>
    existsSync(path.join(rootDir, marker)),
  );
  if (!hasMarker) {
    throw new Error(
      `Directory does not appear to be a project repository root (expected one of: ${PROJECT_ROOT_MARKERS.join(', ')}): ${rootDir}`,
    );
  }
}

function confineOptionalPath(
  rootDir: string,
  targetPath: string | undefined,
  label: string,
  requireSqlExt = false,
): string | undefined {
  if (!targetPath) return undefined;
  const resolved = resolvePathInsideRoot(rootDir, targetPath, label);
  if (requireSqlExt && !resolved.toLowerCase().endsWith('.sql')) {
    throw new Error(`${label} must have a .sql extension: ${targetPath}`);
  }
  return resolved;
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
    version: SERVER_VERSION,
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
        schema: z
          .string()
          .default('public')
          .describe('Target PostgreSQL schema to audit for RLS coverage (default "public").'),
        strict: z
          .boolean()
          .default(false)
          .describe('When true, treat any security lint warning as a failure (ok: false).'),
        supabaseStubs: z
          .boolean()
          .default(true)
          .describe('Bootstrap Supabase auth/storage roles and helper functions (default true).'),
        ignoreExtensions: z
          .union([z.array(z.string()), z.boolean()])
          .optional()
          .describe(
            'Optional extension names (or true for known hosted-only extensions: vector/pgvector, postgis, pg_cron, pg_net, supabase_vault) whose CREATE EXTENSION statements are skipped during PGlite replay.',
          ),
      },
    },
    async ({ rootDir, migrationsDir, upTo, schema, strict, supabaseStubs, ignoreExtensions }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const safeMigrationsDir = confineOptionalPath(root, migrationsDir, 'Migrations directory');
        const result = await verifyMigrations({
          rootDir: root,
          migrationsDir: safeMigrationsDir,
          upTo,
          schema,
          supabaseStubs,
          ignoreExtensions,
        });
        const ok = strict ? result.ok && result.warnings.length === 0 : result.ok;
        return {
          content: [{ type: 'text', text: JSON.stringify({ ...result, ok }) }],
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
        const safeMigrationsDir = confineOptionalPath(root, migrationsDir, 'Migrations directory');
        const result = await inspectSchema({
          rootDir: root,
          migrationsDir: safeMigrationsDir,
          table,
          schema,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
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
        isolate: z
          .boolean()
          .optional()
          .describe('When true, roll back each query transaction so writes do not affect subsequent queries.'),
        maxRows: z
          .number()
          .int()
          .positive()
          .default(50)
          .describe('Maximum number of rows returned per query (default 50).'),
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
    async ({ rootDir, migrationsDir, users, seedSql, seedFile, isolate, maxRows, queries }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const safeMigrationsDir = confineOptionalPath(root, migrationsDir, 'Migrations directory');
        const safeSeedFile = confineOptionalPath(root, seedFile, 'Seed file', true);
        const result = await testRlsQueries({
          rootDir: root,
          migrationsDir: safeMigrationsDir,
          users,
          seedSql,
          seedFile: safeSeedFile,
          isolate,
          queries,
        });
        const cappedResults = result.results.map((r) =>
          r.rows.length > maxRows
            ? {
                ...r,
                rows: r.rows.slice(0, maxRows),
                truncated: true,
                totalRows: r.rows.length,
              }
            : r,
        );
        return {
          content: [{ type: 'text', text: JSON.stringify({ ...result, results: cappedResults }) }],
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
          .optional()
          .describe('Base git ref to compare against (defaults to "main", falling back to "HEAD").'),
        migrationsDir: z
          .string()
          .optional()
          .describe('Optional explicit directory of .sql files.'),
        upTo: z
          .string()
          .optional()
          .describe('Optional migration filename prefix ceiling.'),
        schema: z
          .string()
          .default('public')
          .describe('Target PostgreSQL schema (default "public").'),
      },
    },
    async ({ rootDir, baseRef, migrationsDir, upTo, schema }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const safeMigrationsDir = confineOptionalPath(root, migrationsDir, 'Migrations directory');
        const result = await diffSchema({
          rootDir: root,
          baseRef,
          migrationsDir: safeMigrationsDir,
          upTo,
          schema,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'check_types',
    {
      title: 'Check or Generate Database TypeScript Types',
      description:
        'Generate Supabase-compatible TypeScript Database types from live PGlite schema and verify whether the target types file is in sync (or write it atomically when write=true).',
      inputSchema: {
        rootDir: z
          .string()
          .optional()
          .describe('Repository root directory (defaults to current working directory).'),
        migrationsDir: z
          .string()
          .optional()
          .describe('Optional explicit directory of .sql files.'),
        filePath: z
          .string()
          .optional()
          .describe(
            'Optional target TypeScript file path inside rootDir (auto-detects types/database.ts, src/types/database.ts, lib/database.types.ts, or src/lib/database.types.ts).',
          ),
        schema: z
          .string()
          .default('public')
          .describe('Target PostgreSQL schema (default "public").'),
        write: z
          .boolean()
          .default(false)
          .describe('When true, write generated types to disk atomically (default false).'),
      },
    },
    async ({ rootDir, migrationsDir, filePath, schema, write }) => {
      try {
        const root = rootDir ?? defaultRoot;
        assertRootExists(root);
        const safeMigrationsDir = confineOptionalPath(root, migrationsDir, 'Migrations directory');
        const safeFilePath = confineOptionalPath(root, filePath, 'Types file');
        const result = await checkTypesDrift({
          rootDir: root,
          migrationsDir: safeMigrationsDir,
          filePath: safeFilePath,
          schema,
          write,
        });
        const payload =
          result.inSync || result.wrote
            ? (({ code: _code, ...rest }) => rest)(result)
            : result;
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
