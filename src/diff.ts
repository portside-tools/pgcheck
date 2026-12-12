import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverSqlSource } from './discover.js';
import { inspectSchema } from './harness.js';
import type {
  AlteredColumnDiff,
  AlteredFunctionDiff,
  AlteredPolicyDiff,
  ColumnInfo,
  DiffSchemaOptions,
  FunctionInfo,
  PolicyInfo,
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

function validateBaseRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    /\s/.test(trimmed) ||
    /[\x00-\x1f\x7f]/.test(trimmed) ||
    trimmed.includes(':')
  ) {
    throw new Error(`Invalid git ref: "${ref}"`);
  }
  return trimmed;
}

function resolveBaseRef(
  rootDir: string,
  explicitRef?: string,
): { label: string; commitSha: string | null } {
  if (explicitRef !== undefined) {
    const validated = validateBaseRef(explicitRef);
    const resolved = runGit(rootDir, [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${validated}^{commit}`,
    ]);
    if (resolved === null) {
      throw new Error(`Unable to resolve base git ref "${validated}" to a commit.`);
    }
    return { label: validated, commitSha: resolved.trim() };
  }

  const mainSha = runGit(rootDir, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    'main^{commit}',
  ]);
  if (mainSha !== null) {
    return { label: 'main', commitSha: mainSha.trim() };
  }

  const headSha = runGit(rootDir, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    'HEAD^{commit}',
  ]);
  if (headSha !== null) {
    return { label: 'HEAD', commitSha: headSha.trim() };
  }

  return { label: 'main', commitSha: null };
}

function toPosixRelative(rootDir: string, targetPath: string): string {
  const abs = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(rootDir, targetPath);
  return path.relative(rootDir, abs).split(path.sep).join('/');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function filterBasePathsUpTo(
  paths: string[],
  upTo?: string,
  isPrisma = false,
): string[] {
  if (!upTo) return paths;
  return paths.filter((p) => {
    const name = isPrisma
      ? p.replace(/^prisma\/migrations\//, '')
      : path.posix.basename(p);
    return name <= upTo || name.startsWith(upTo);
  });
}

function selectBaseSqlPaths(
  allPaths: string[],
  rootDir: string,
  options: DiffSchemaOptions,
): string[] {
  if (options.sqlPaths && options.sqlPaths.length > 0) {
    const allSet = new Set(allPaths);
    const matched = options.sqlPaths
      .map((p) => toPosixRelative(rootDir, p))
      .filter((rel) => allSet.has(rel));
    return filterBasePathsUpTo(matched, options.upTo);
  }

  if (options.migrationsDir) {
    const relDir = toPosixRelative(rootDir, options.migrationsDir).replace(/\/+$/, '');
    const re = relDir
      ? new RegExp(`^${escapeRegExp(relDir)}/[^/]+\\.sql$`)
      : /^[^/]+\.sql$/;
    return filterBasePathsUpTo(
      allPaths.filter((p) => re.test(p)).sort(),
      options.upTo,
    );
  }

  const supabaseMigrations = allPaths
    .filter((p) => /^supabase\/migrations\/[^/]+\.sql$/.test(p))
    .sort();
  if (supabaseMigrations.length > 0) {
    return filterBasePathsUpTo(supabaseMigrations, options.upTo);
  }

  if (allPaths.includes('supabase/schema.sql')) {
    return ['supabase/schema.sql'];
  }

  const prismaMigrations = allPaths
    .filter((p) => /^prisma\/migrations\/[^/]+\/migration\.sql$/.test(p))
    .sort();
  if (prismaMigrations.length > 0) {
    return filterBasePathsUpTo(prismaMigrations, options.upTo, true);
  }

  const drizzleMigrations = allPaths
    .filter((p) => /^drizzle\/[^/]+\.sql$/.test(p))
    .sort();
  if (drizzleMigrations.length > 0) {
    return filterBasePathsUpTo(drizzleMigrations, options.upTo);
  }

  const migrationsDir = allPaths.filter((p) => /^migrations\/[^/]+\.sql$/.test(p)).sort();
  if (migrationsDir.length > 0) {
    return filterBasePathsUpTo(migrationsDir, options.upTo);
  }

  const dbMigrationsDir = allPaths.filter((p) => /^db\/migrations\/[^/]+\.sql$/.test(p)).sort();
  if (dbMigrationsDir.length > 0) {
    return filterBasePathsUpTo(dbMigrationsDir, options.upTo);
  }

  return [];
}

function formatFunctionSignature(fn: FunctionInfo): string {
  return `${fn.name}(${fn.arguments})`;
}

function policiesDiffer(a: PolicyInfo, b: PolicyInfo): boolean {
  const rolesA = [...a.roles].sort().join(',');
  const rolesB = [...b.roles].sort().join(',');
  return (
    a.command !== b.command ||
    a.permissive !== b.permissive ||
    rolesA !== rolesB ||
    (a.using ?? null) !== (b.using ?? null) ||
    (a.withCheck ?? null) !== (b.withCheck ?? null)
  );
}

async function inspectBaseRefSchema(
  rootDir: string,
  commitSha: string | null,
  schema: string,
  supabaseStubs: boolean,
  options: DiffSchemaOptions,
): Promise<{ tables: TableSchemaInfo[]; functions: FunctionInfo[] }> {
  if (!commitSha) {
    return { tables: [], functions: [] };
  }

  const prefix = (runGit(rootDir, ['rev-parse', '--show-prefix']) ?? '').trim();
  const treeOutput = runGit(rootDir, [
    '-c',
    'core.quotepath=false',
    'ls-tree',
    '-r',
    '--name-only',
    commitSha,
  ]);
  if (!treeOutput) {
    return { tables: [], functions: [] };
  }

  const allPaths = treeOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const selectedPaths = selectBaseSqlPaths(allPaths, rootDir, options);
  if (selectedPaths.length === 0) {
    return { tables: [], functions: [] };
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pgcheck-diff-'));
  try {
    const sqlPaths: string[] = [];
    for (const relPath of selectedPaths) {
      const content = runGit(rootDir, ['show', `${commitSha}:${prefix}${relPath}`]);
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

async function inspectWorkingTreeSchema(
  rootDir: string,
  schema: string,
  supabaseStubs: boolean,
  options: DiffSchemaOptions,
): Promise<{ tables: TableSchemaInfo[]; functions: FunctionInfo[] }> {
  let sourceFilesCount: number;
  try {
    const source = discoverSqlSource({
      rootDir,
      migrationsDir: options.migrationsDir,
      sqlPaths: options.sqlPaths,
      upTo: options.upTo,
      allowExternalPaths: options.allowExternalPaths,
    });
    sourceFilesCount = source.files.length;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.startsWith('No SQL migrations or schema found under ') ||
      msg.startsWith('No .sql files found in directory: ')
    ) {
      return { tables: [], functions: [] };
    }
    throw err;
  }

  if (sourceFilesCount === 0) {
    return { tables: [], functions: [] };
  }

  const inspected = await inspectSchema({
    rootDir,
    migrationsDir: options.migrationsDir,
    sqlPaths: options.sqlPaths,
    upTo: options.upTo,
    schema,
    supabaseStubs,
    allowExternalPaths: options.allowExternalPaths,
  });
  return { tables: inspected.tables, functions: inspected.functions };
}

/**
 * Compares the live PGlite schema of the current working tree against a base git ref
 * (defaulting to `main`, falling back to `HEAD`, or an empty schema if the base ref has no SQL).
 */
export async function diffSchema(options: DiffSchemaOptions = {}): Promise<SchemaDiffResult> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const schema = options.schema ?? 'public';
  const supabaseStubs = options.supabaseStubs ?? true;

  const resolvedBase = resolveBaseRef(rootDir, options.baseRef);

  const [current, base] = await Promise.all([
    inspectWorkingTreeSchema(rootDir, schema, supabaseStubs, options),
    inspectBaseRefSchema(rootDir, resolvedBase.commitSha, schema, supabaseStubs, options),
  ]);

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

    const rlsForcedChanged =
      baseTable.rlsForced !== curTable.rlsForced
        ? { from: baseTable.rlsForced, to: curTable.rlsForced }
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
      } else if (
        prev.dataType !== col.dataType ||
        prev.nullable !== col.nullable ||
        prev.defaultValue !== col.defaultValue
      ) {
        alteredColumns.push({
          name: col.name,
          fromType: prev.dataType,
          toType: col.dataType,
          fromNullable: prev.nullable,
          toNullable: col.nullable,
          fromDefault: prev.defaultValue,
          toDefault: col.defaultValue,
        });
      }
    }

    for (const col of baseTable.columns) {
      if (!curCols.has(col.name)) {
        droppedColumns.push(col.name);
      }
    }

    const basePolicyMap = new Map(baseTable.policies.map((p) => [p.name, p]));
    const curPolicyMap = new Map(curTable.policies.map((p) => [p.name, p]));

    const addedPolicies = [...curPolicyMap.keys()].filter((p) => !basePolicyMap.has(p)).sort();
    const droppedPolicies = [...basePolicyMap.keys()].filter((p) => !curPolicyMap.has(p)).sort();
    const alteredPolicies: AlteredPolicyDiff[] = [];

    for (const [policyName, curPolicy] of curPolicyMap.entries()) {
      const prevPolicy = basePolicyMap.get(policyName);
      if (prevPolicy && policiesDiffer(prevPolicy, curPolicy)) {
        alteredPolicies.push({ name: policyName, from: prevPolicy, to: curPolicy });
      }
    }
    alteredPolicies.sort((a, b) => a.name.localeCompare(b.name));

    if (
      rlsChanged ||
      rlsForcedChanged ||
      addedColumns.length > 0 ||
      droppedColumns.length > 0 ||
      alteredColumns.length > 0 ||
      addedPolicies.length > 0 ||
      droppedPolicies.length > 0 ||
      alteredPolicies.length > 0
    ) {
      const diffEntry: TableSchemaDiff = {
        table: tableName,
        addedColumns,
        droppedColumns,
        alteredColumns,
        addedPolicies,
        droppedPolicies,
        alteredPolicies,
      };
      if (rlsChanged) {
        diffEntry.rlsChanged = rlsChanged;
      }
      if (rlsForcedChanged) {
        diffEntry.rlsForcedChanged = rlsForcedChanged;
      }
      tableChanges.push(diffEntry);
    }
  }

  const baseFuncMap = new Map(base.functions.map((f) => [formatFunctionSignature(f), f]));
  const curFuncMap = new Map(current.functions.map((f) => [formatFunctionSignature(f), f]));

  const addedFunctions = [...curFuncMap.keys()].filter((f) => !baseFuncMap.has(f)).sort();
  const droppedFunctions = [...baseFuncMap.keys()].filter((f) => !curFuncMap.has(f)).sort();
  const alteredFunctions: AlteredFunctionDiff[] = [];

  for (const [sig, curFn] of curFuncMap.entries()) {
    const prevFn = baseFuncMap.get(sig);
    if (
      prevFn &&
      (prevFn.returnType !== curFn.returnType ||
        prevFn.securityDefiner !== curFn.securityDefiner)
    ) {
      alteredFunctions.push({
        signature: sig,
        fromReturnType: prevFn.returnType,
        toReturnType: curFn.returnType,
        fromSecurityDefiner: prevFn.securityDefiner,
        toSecurityDefiner: curFn.securityDefiner,
      });
    }
  }
  alteredFunctions.sort((a, b) => a.signature.localeCompare(b.signature));

  const hasChanges =
    addedTables.length > 0 ||
    droppedTables.length > 0 ||
    tableChanges.length > 0 ||
    addedFunctions.length > 0 ||
    droppedFunctions.length > 0 ||
    alteredFunctions.length > 0;

  return {
    baseRef: resolvedBase.label,
    schema,
    hasChanges,
    addedTables,
    droppedTables,
    tableChanges,
    addedFunctions,
    droppedFunctions,
    alteredFunctions,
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
      if (change.rlsForcedChanged) {
        const fromLabel = change.rlsForcedChanged.from ? 'ON' : 'OFF';
        const toLabel = change.rlsForcedChanged.to ? 'ON' : 'OFF';
        lines.push(`- FORCE RLS: ${fromLabel} -> ${toLabel}`);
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
        const defaultNote =
          col.fromDefault !== col.toDefault
            ? `, default ${col.fromDefault ?? 'none'} -> ${col.toDefault ?? 'none'}`
            : '';
        lines.push(
          `- ~ column \`${col.name}\`: \`${col.fromType}\` (${fromNull}) -> \`${col.toType}\` (${toNull})${defaultNote}`,
        );
      }
      for (const policy of change.addedPolicies) {
        lines.push(`- + policy "${policy}"`);
      }
      for (const policy of change.droppedPolicies) {
        lines.push(`- - policy "${policy}"`);
      }
      for (const policy of change.alteredPolicies) {
        lines.push(`- ~ policy "${policy.name}" definition changed`);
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

  if (diff.alteredFunctions.length > 0) {
    lines.push('');
    lines.push('### Modified Functions');
    for (const fn of diff.alteredFunctions) {
      const fromSec = fn.fromSecurityDefiner ? 'SECURITY DEFINER' : 'SECURITY INVOKER';
      const toSec = fn.toSecurityDefiner ? 'SECURITY DEFINER' : 'SECURITY INVOKER';
      lines.push(
        `- ~ \`${diff.schema}.${fn.signature}\`: returns \`${fn.fromReturnType}\` (${fromSec}) -> \`${fn.toReturnType}\` (${toSec})`,
      );
    }
  }

  return lines.join('\n');
}
