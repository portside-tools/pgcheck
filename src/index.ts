#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  formatInspectReport,
  formatQueryReport,
  formatTypesReport,
  formatVerifyReport,
  parseDiffArgs,
  parseInspectArgs,
  parseQueryArgs,
  parseTypesArgs,
  parseVerifyArgs,
  shouldFailVerify,
} from './cli.js';
import {
  checkTypesDrift,
  diffSchema,
  formatSchemaDiffMarkdown,
  inspectSchema,
  testRlsQueries,
  verifyMigrations,
} from './harness.js';
import { createPgcheckServer } from './server.js';

const USAGE = `pgcheck - Zero-Docker in-memory PGlite verifier for Postgres/Supabase migrations & RLS

Usage:
  pgcheck                 Start the MCP server over stdio
  pgcheck mcp             Start the MCP server over stdio
  pgcheck verify [--dir <path>] [--migrations <dir>] [--up-to <prefix>] [--schema <name>] [--ignore-extensions <list>] [--strict] [--json]
                          Replay migrations in PGlite and audit RLS coverage
  pgcheck inspect [--dir <path>] [--migrations <dir>] [--table <name>] [--schema <name>] [--json]
                          Inspect live tables, columns, RLS policies, and functions
  pgcheck query --sql "<sql>" [--as <uuid|anon|service_role>] [--seed <file>] [--dir <path>] [--json]
                          Run a role-scoped SQL query against replayed migrations
  pgcheck diff [--dir <path>] [--base <ref>] [--migrations <dir>] [--up-to <prefix>] [--schema <name>] [--json]
                          Diff working-tree schema against a base git ref (default: main)
  pgcheck types [--dir <path>] [--file <path>] [--schema <name>] [--write] [--check] [--json]
                          Generate or verify Supabase-compatible TypeScript types from live schema`;

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;
  const defaultRoot = process.cwd();

  if (command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }

  if (command === 'verify') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseVerifyArgs(args);
    const result = await verifyMigrations({
      rootDir: parsed.rootDir ?? defaultRoot,
      migrationsDir: parsed.migrationsDir,
      upTo: parsed.upTo,
      schema: parsed.schema,
      ignoreExtensions: parsed.ignoreExtensions,
    });
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatVerifyReport(result));
    process.exitCode = shouldFailVerify(result, parsed.strict) ? 1 : 0;
    return;
  }

  if (command === 'inspect') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseInspectArgs(args);
    const result = await inspectSchema({
      rootDir: parsed.rootDir ?? defaultRoot,
      migrationsDir: parsed.migrationsDir,
      table: parsed.table,
      schema: parsed.schema,
    });
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatInspectReport(result));
    return;
  }

  if (command === 'query') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseQueryArgs(args);
    const result = await testRlsQueries({
      rootDir: parsed.rootDir ?? defaultRoot,
      migrationsDir: parsed.migrationsDir,
      seedFile: parsed.seedFile,
      queries: [
        {
          role: parsed.role,
          userId: parsed.userId,
          email: parsed.email,
          sql: parsed.sql,
        },
      ],
    });
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatQueryReport(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }

  if (command === 'diff') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseDiffArgs(args);
    const result = await diffSchema({
      rootDir: parsed.rootDir ?? defaultRoot,
      baseRef: parsed.baseRef,
      migrationsDir: parsed.migrationsDir,
      upTo: parsed.upTo,
      schema: parsed.schema,
    });
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatSchemaDiffMarkdown(result));
    return;
  }

  if (command === 'types') {
    if (args.includes('--help') || args.includes('-h')) {
      console.log(USAGE);
      return;
    }
    const parsed = parseTypesArgs(args);
    const result = await checkTypesDrift({
      rootDir: parsed.rootDir ?? defaultRoot,
      migrationsDir: parsed.migrationsDir,
      filePath: parsed.filePath,
      schema: parsed.schema,
      write: parsed.write,
    });
    console.log(parsed.json ? JSON.stringify(result, null, 2) : formatTypesReport(result));
    if (parsed.check && !result.inSync) {
      process.exitCode = 1;
    }
    return;
  }

  if (!command || command === 'mcp') {
    const server = createPgcheckServer(defaultRoot);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    return;
  }

  console.error(`Unknown command: ${command}\nRun "pgcheck --help" for usage.`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
