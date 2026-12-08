import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectSchema } from './harness.js';
import type {
  AlteredColumnDiff,
  ColumnInfo,
  DiffSchemaOptions,
  FunctionInfo,
  SchemaDiffResult,
  TableSchemaDiff,
  TableSchemaInfo,
} from './types.js';

const GIT_MAX_BUFFER = 50 * 1024 * 1024;

function runGit(rootDir: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return null;
  }
}

function resolveBaseRef(rootDir: string, requestedRef: string): string | null {
  if (runGit(rootDir, ['rev-parse', '--verify', '--quiet', requestedRef]) !== null) {
    return requestedRef;
  }
  if (
    requestedRef !== 'HEAD' &&
    runGit(rootDir, ['rev-parse', '--verify', '--quiet', 'HEAD']) !== null
  ) {
    return 'HEAD';
  }
  return null;
}

function selectBaseSqlPaths(allPaths: string[]): string[] {
  const supabaseMigrations = allPaths
    .filter((p) => /^supabase\/migrations\/[^/]+\.sql$/.test(p))
    .sort();
  if (supabaseMigrations.length > 0) {
    return supabaseMigrations;
  }

  if (allPaths.includes('supabase/schema.sql')) {
    return ['supabase/schema.sql'];
  }

  const prismaMigrations = allPaths
    .filter((p) => /^prisma\/migrations\/[^/]+\/migration\.sql$/.test(p))
    .sort();
  if (prismaMigrations.length > 0) {
    return prismaMigrations;
  }

  const migrationsDir = allPaths.filter((p) => /^migrations\/[^/]+\.sql$/.test(p)).sort();
  if (migrationsDir.length > 0) {
    return migrationsDir;
  }

  const dbMigrationsDir = allPaths.filter((p) => /^db\/migrations\/[^/]+\.sql$/.test(p)).sort();
  if (dbMigrationsDir.length > 0) {
    return dbMigrationsDir;
  }

  return [];
}

function formatFunctionSignature(fn: FunctionInfo): string {
  return `${fn.name}(${fn.arguments})`;
}

async function inspectBaseRefSchema(
  rootDir: string,
  baseRef: string | null,
  schema: string,
  supabaseStubs: boolean,
): Promise<{ tables: TableSchemaInfo[]; functions: FunctionInfo[] }> {
  if (!baseRef) {
    return { tables: [], functions: [] };
  }

  const treeOutput = runGit(rootDir, ['ls-tree', '-r', '--name-only', baseRef]);
  if (!treeOutput) {
    return { tables: [], functions: [] };
  }

  const allPaths = treeOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const selectedPaths = selectBaseSqlPaths(allPaths);
  if (selectedPaths.length === 0) {
    return { tables: [], functions: [] };
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pgcheck-diff-'));
  try {
    const sqlPaths: string[] = [];
    for (const relPath of selectedPaths) {
      const content = runGit(rootDir, ['show', `${baseRef}:${relPath}`]);
      if (content === null) {
        continue;
      }
      const destPath = path.join(tmpDir, ...relPath.split('/'));
      mkdirSync(path.dirname(destPath), { recursive: true });
      writeFileSync(destPath, content, 'utf8');
      sqlPaths.push(destPath);
    }

    if (sqlPaths.length === 0) {
      return { tables: [], functions: [] };
    }

    const inspected = await inspectSchema({
      rootDir: tmpDir,
      sqlPaths,
      schema,
      supabaseStubs,
    });
    return { tables: inspected.tables, functions: inspected.functions };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Compares the live PGlite schema of the current working tree against a base git ref
 * (defaulting to `main`, falling back to `HEAD`, or an empty schema if the base ref has no SQL).
 */
export async function diffSchema(options: DiffSchemaOptions = {}): Promise<SchemaDiffResult> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const requestedBaseRef = options.baseRef ?? 'main';
  const schema = options.schema ?? 'public';
  const supabaseStubs = options.supabaseStubs ?? true;

  const current = await inspectSchema({
    rootDir,
    schema,
    supabaseStubs,
  });

  const resolvedBaseRef = resolveBaseRef(rootDir, requestedBaseRef);
  const base = await inspectBaseRefSchema(rootDir, resolvedBaseRef, schema, supabaseStubs);

  const baseTableMap = new Map(base.tables.map((t) => [t.name, t]));
  const currentTableMap = new Map(current.tables.map((t) => [t.name, t]));

  const addedTables: string[] = [];
  const droppedTables: string[] = [];
  const tableChanges: TableSchemaDiff[] = [];

  for (const name of currentTableMap.keys()) {
    if (!baseTableMap.has(name)) {
      addedTables.push(name);
    }
  }
  addedTables.sort();

  for (const name of baseTableMap.keys()) {
    if (!currentTableMap.has(name)) {
      droppedTables.push(name);
    }
  }
  droppedTables.sort();

  const commonTables = [...currentTableMap.keys()]
    .filter((name) => baseTableMap.has(name))
    .sort();

  for (const tableName of commonTables) {
    const baseTable = baseTableMap.get(tableName)!;
    const curTable = currentTableMap.get(tableName)!;

    const rlsChanged =
      baseTable.rlsEnabled !== curTable.rlsEnabled
        ? { from: baseTable.rlsEnabled, to: curTable.rlsEnabled }
        : undefined;

    const baseCols = new Map(baseTable.columns.map((c) => [c.name, c]));
    const curCols = new Map(curTable.columns.map((c) => [c.name, c]));

    const addedColumns: ColumnInfo[] = [];
    const droppedColumns: string[] = [];
    const alteredColumns: AlteredColumnDiff[] = [];

    for (const col of curTable.columns) {
      const prev = baseCols.get(col.name);
      if (!prev) {
        addedColumns.push(col);
      } else if (prev.dataType !== col.dataType || prev.nullable !== col.nullable) {
        alteredColumns.push({
          name: col.name,
          fromType: prev.dataType,
          toType: col.dataType,
          fromNullable: prev.nullable,
          toNullable: col.nullable,
        });
      }
    }

    for (const col of baseTable.columns) {
      if (!curCols.has(col.name)) {
        droppedColumns.push(col.name);
      }
    }

    const basePolicies = new Set(baseTable.policies.map((p) => p.name));
    const curPolicies = new Set(curTable.policies.map((p) => p.name));

    const addedPolicies = [...curPolicies].filter((p) => !basePolicies.has(p)).sort();
    const droppedPolicies = [...basePolicies].filter((p) => !curPolicies.has(p)).sort();

    if (
      rlsChanged ||
      addedColumns.length > 0 ||
      droppedColumns.length > 0 ||
      alteredColumns.length > 0 ||
      addedPolicies.length > 0 ||
      droppedPolicies.length > 0
    ) {
      const diffEntry: TableSchemaDiff = {
        table: tableName,
        addedColumns,
        droppedColumns,
        alteredColumns,
        addedPolicies,
        droppedPolicies,
      };
      if (rlsChanged) {
        diffEntry.rlsChanged = rlsChanged;
      }
      tableChanges.push(diffEntry);
    }
  }

  const baseFuncs = new Set(base.functions.map(formatFunctionSignature));
  const curFuncs = new Set(current.functions.map(formatFunctionSignature));

  const addedFunctions = [...curFuncs].filter((f) => !baseFuncs.has(f)).sort();
  const droppedFunctions = [...baseFuncs].filter((f) => !curFuncs.has(f)).sort();

  const hasChanges =
    addedTables.length > 0 ||
    droppedTables.length > 0 ||
    tableChanges.length > 0 ||
    addedFunctions.length > 0 ||
    droppedFunctions.length > 0;

  return {
    baseRef: resolvedBaseRef ?? requestedBaseRef,
    schema,
    hasChanges,
    addedTables,
    droppedTables,
    tableChanges,
    addedFunctions,
    droppedFunctions,
  };
}

/**
 * Formats a SchemaDiffResult into clean Markdown suitable for CLI or MCP output.
 */
export function formatSchemaDiffMarkdown(diff: SchemaDiffResult): string {
  const lines: string[] = [];
  lines.push(`## Schema Diff (\`${diff.baseRef}\` -> working tree, schema \`${diff.schema}\`)`);

  if (!diff.hasChanges) {
    lines.push('');
    lines.push('No schema changes detected.');
    return lines.join('\n');
  }

  if (diff.addedTables.length > 0) {
    lines.push('');
    lines.push('### Added Tables');
    for (const table of diff.addedTables) {
      lines.push(`- \`${diff.schema}.${table}\``);
    }
  }

  if (diff.droppedTables.length > 0) {
    lines.push('');
    lines.push('### Dropped Tables');
    for (const table of diff.droppedTables) {
      lines.push(`- \`${diff.schema}.${table}\``);
    }
  }

  if (diff.tableChanges.length > 0) {
    lines.push('');
    lines.push('### Modified Tables');
    for (const change of diff.tableChanges) {
      lines.push('');
      lines.push(`#### \`${diff.schema}.${change.table}\``);
      if (change.rlsChanged) {
        const fromLabel = change.rlsChanged.from ? 'ON' : 'OFF';
        const toLabel = change.rlsChanged.to ? 'ON' : 'OFF';
        lines.push(`- RLS: ${fromLabel} -> ${toLabel}`);
      }
      for (const col of change.addedColumns) {
        const nullable = col.nullable ? 'nullable' : 'not null';
        lines.push(`- + column \`${col.name}\`: \`${col.dataType}\` (${nullable})`);
      }
      for (const colName of change.droppedColumns) {
        lines.push(`- - column \`${colName}\``);
      }
      for (const col of change.alteredColumns) {
        const fromNull = col.fromNullable ? 'nullable' : 'not null';
        const toNull = col.toNullable ? 'nullable' : 'not null';
        lines.push(
          `- ~ column \`${col.name}\`: \`${col.fromType}\` (${fromNull}) -> \`${col.toType}\` (${toNull})`,
        );
      }
      for (const policy of change.addedPolicies) {
        lines.push(`- + policy "${policy}"`);
      }
      for (const policy of change.droppedPolicies) {
        lines.push(`- - policy "${policy}"`);
      }
    }
  }

  if (diff.addedFunctions.length > 0) {
    lines.push('');
    lines.push('### Added Functions');
    for (const fn of diff.addedFunctions) {
      lines.push(`- \`${diff.schema}.${fn}\``);
    }
  }

  if (diff.droppedFunctions.length > 0) {
    lines.push('');
    lines.push('### Dropped Functions');
    for (const fn of diff.droppedFunctions) {
      lines.push(`- \`${diff.schema}.${fn}\``);
    }
  }

  return lines.join('\n');
}
