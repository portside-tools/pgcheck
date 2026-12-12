import type {
  CheckTypesDriftResult,
  PgRole,
  SchemaInspectionResult,
  TestRlsQueriesResult,
  VerifyMigrationsResult,
} from './types.js';

export interface ParsedVerifyArgs {
  rootDir?: string;
  migrationsDir?: string;
  upTo?: string;
  schema?: string;
  ignoreExtensions?: string[];
  strict: boolean;
  json: boolean;
}

export interface ParsedInspectArgs {
  rootDir?: string;
  migrationsDir?: string;
  table?: string;
  schema?: string;
  json: boolean;
}

export interface ParsedQueryArgs {
  rootDir?: string;
  migrationsDir?: string;
  sql: string;
  role: PgRole;
  userId?: string;
  email?: string;
  seedFile?: string;
  json: boolean;
}

export interface ParsedDiffArgs {
  rootDir?: string;
  baseRef?: string;
  migrationsDir?: string;
  upTo?: string;
  schema?: string;
  json: boolean;
}

export interface ParsedTypesArgs {
  rootDir?: string;
  migrationsDir?: string;
  filePath?: string;
  schema?: string;
  write: boolean;
  check: boolean;
  json: boolean;
}

function takeValue(
  args: string[],
  index: number,
  flag: string,
  allowLeadingDash = false,
): string {
  const val = args[index + 1];
  if (val === undefined || (!allowLeadingDash && val.startsWith('--'))) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

export function parseVerifyArgs(args: string[]): ParsedVerifyArgs {
  const parsed: ParsedVerifyArgs = { strict: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--migrations') {
      parsed.migrationsDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--up-to') {
      parsed.upTo = takeValue(args, i, arg);
      i++;
    } else if (arg === '--schema') {
      parsed.schema = takeValue(args, i, arg);
      i++;
    } else if (arg === '--ignore-extensions') {
      const val = takeValue(args, i, arg);
      i++;
      const list = val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      parsed.ignoreExtensions = [...(parsed.ignoreExtensions ?? []), ...list];
    } else if (arg === '--strict') {
      parsed.strict = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for verify: ${arg}`);
    }
  }
  return parsed;
}

export function parseInspectArgs(args: string[]): ParsedInspectArgs {
  const parsed: ParsedInspectArgs = { json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--migrations') {
      parsed.migrationsDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--table') {
      parsed.table = takeValue(args, i, arg);
      i++;
    } else if (arg === '--schema') {
      parsed.schema = takeValue(args, i, arg);
      i++;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for inspect: ${arg}`);
    }
  }
  return parsed;
}

export function parseQueryArgs(args: string[]): ParsedQueryArgs {
  let sql = '';
  let role: PgRole = 'authenticated';
  let userId: string | undefined;
  let email: string | undefined;
  let rootDir: string | undefined;
  let migrationsDir: string | undefined;
  let seedFile: string | undefined;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--sql') {
      sql = takeValue(args, i, arg, true);
      i++;
    } else if (arg === '--as') {
      const target = takeValue(args, i, arg);
      i++;
      if (target === 'anon' || target === 'service_role' || target === 'authenticated') {
        role = target;
      } else {
        role = 'authenticated';
        userId = target;
      }
    } else if (arg === '--role') {
      const val = takeValue(args, i, arg);
      i++;
      if (val !== 'anon' && val !== 'authenticated' && val !== 'service_role') {
        throw new Error(`Invalid --role "${val}". Expected anon, authenticated, or service_role.`);
      }
      role = val;
    } else if (arg === '--user') {
      userId = takeValue(args, i, arg);
      i++;
    } else if (arg === '--email') {
      email = takeValue(args, i, arg);
      i++;
    } else if (arg === '--seed') {
      seedFile = takeValue(args, i, arg);
      i++;
    } else if (arg === '--dir' || arg === '--root') {
      rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--migrations') {
      migrationsDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`Unknown flag for query: ${arg}`);
    }
  }

  if (!sql.trim()) {
    throw new Error('Missing required --sql "<query>" argument.');
  }

  return { rootDir, migrationsDir, sql, role, userId, email, seedFile, json };
}

export function parseDiffArgs(args: string[]): ParsedDiffArgs {
  const parsed: ParsedDiffArgs = { json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--base') {
      parsed.baseRef = takeValue(args, i, arg);
      i++;
    } else if (arg === '--migrations') {
      parsed.migrationsDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--up-to') {
      parsed.upTo = takeValue(args, i, arg);
      i++;
    } else if (arg === '--schema') {
      parsed.schema = takeValue(args, i, arg);
      i++;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for diff: ${arg}`);
    }
  }
  return parsed;
}

export function parseTypesArgs(args: string[]): ParsedTypesArgs {
  const parsed: ParsedTypesArgs = { write: false, check: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--dir' || arg === '--root') {
      parsed.rootDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--migrations') {
      parsed.migrationsDir = takeValue(args, i, arg);
      i++;
    } else if (arg === '--file') {
      parsed.filePath = takeValue(args, i, arg);
      i++;
    } else if (arg === '--schema') {
      parsed.schema = takeValue(args, i, arg);
      i++;
    } else if (arg === '--write') {
      parsed.write = true;
    } else if (arg === '--check') {
      parsed.check = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else {
      throw new Error(`Unknown flag for types: ${arg}`);
    }
  }
  return parsed;
}

export function shouldFailVerify(result: VerifyMigrationsResult, strict: boolean): boolean {
  if (!result.ok) return true;
  if (strict && result.warnings.length > 0) return true;
  return false;
}

export function formatVerifyReport(result: VerifyMigrationsResult): string {
  const lines: string[] = [];
  lines.push(
    `pgcheck verify (${result.sourceKind}) — ${result.appliedCount}/${result.totalFiles} SQL files applied`,
  );

  for (const step of result.steps) {
    if (step.ok) {
      lines.push(`  [OK]   ${step.relativePath} (${step.durationMs}ms)`);
    } else {
      lines.push(`  [FAIL] ${step.relativePath} (${step.durationMs}ms)`);
      if (step.error) {
        lines.push(`         Error: ${step.error.message}`);
        if (step.error.detail) lines.push(`         Detail: ${step.error.detail}`);
        if (step.error.hint) lines.push(`         Hint: ${step.error.hint}`);
      }
    }
  }

  if (result.rlsAudit.length > 0) {
    const schemaName = result.rlsAudit[0]!.schema;
    lines.push('');
    lines.push(`RLS Audit (${schemaName} schema):`);
    for (const table of result.rlsAudit) {
      const status = table.rlsEnabled
        ? table.policyCount > 0
          ? 'RLS ON '
          : 'RLS ON (0 policies)'
        : 'RLS OFF';
      lines.push(
        `  [${status}] ${table.schema}.${table.table} (${table.policyCount} ${table.policyCount === 1 ? 'policy' : 'policies'})`,
      );
    }
  }

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push('Warnings:');
    for (const warning of result.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }

  return lines.join('\n');
}

export function formatInspectReport(result: SchemaInspectionResult): string {
  const lines: string[] = [];
  lines.push(
    `pgcheck inspect (${result.sourceKind}) — ${result.tables.length} tables, ${result.functions.length} functions`,
  );

  for (const table of result.tables) {
    lines.push('');
    lines.push(
      `Table ${table.schema}.${table.name} [RLS: ${table.rlsEnabled ? 'ON' : 'OFF'}, policies: ${table.policies.length}]`,
    );
    for (const col of table.columns) {
      const nullable = col.nullable ? 'nullable' : 'not null';
      const def = col.defaultValue ? ` default ${col.defaultValue}` : '';
      lines.push(`  - ${col.name}: ${col.dataType} (${nullable}${def})`);
    }
    for (const pol of table.policies) {
      lines.push(
        `  * policy "${pol.name}" FOR ${pol.command} TO ${pol.roles.join(', ')}${pol.using ? ` USING (${pol.using})` : ''}${pol.withCheck ? ` WITH CHECK (${pol.withCheck})` : ''}`,
      );
    }
  }

  if (result.functions.length > 0) {
    lines.push('');
    lines.push('Functions:');
    for (const fn of result.functions) {
      const sec = fn.securityDefiner ? ' [SECURITY DEFINER]' : '';
      lines.push(`  - ${fn.schema}.${fn.name}(${fn.arguments}) -> ${fn.returnType}${sec}`);
    }
  }

  return lines.join('\n');
}

export function formatQueryReport(result: TestRlsQueriesResult): string {
  const lines: string[] = [];
  for (const r of result.results) {
    const actor = r.userId ? `${r.role} (${r.userId})` : r.role;
    const header = r.label ? `${r.label} [${actor}]` : `[${actor}]`;
    if (r.ok) {
      lines.push(`[OK] ${header} — ${r.rowCount} row(s)`);
      if (r.rows.length > 0) {
        lines.push(JSON.stringify(r.rows, null, 2));
      }
    } else {
      lines.push(`[FAIL] ${header} — ${r.error}`);
    }
  }
  return lines.join('\n');
}

export function formatTypesReport(result: CheckTypesDriftResult): string {
  const counts = `${result.tableCount} ${result.tableCount === 1 ? 'table' : 'tables'}, ${result.functionCount} ${result.functionCount === 1 ? 'function' : 'functions'}`;
  if (result.wrote) {
    return `[OK] pgcheck types — wrote ${result.filePath} (${counts})`;
  }
  if (result.inSync) {
    return `[OK] pgcheck types — ${result.filePath} is in sync (${counts})`;
  }
  if (!result.exists) {
    return `[DRIFT] pgcheck types — ${result.filePath} does not exist (${counts}). Run "pgcheck types --write" to generate it.`;
  }
  return `[DRIFT] pgcheck types — ${result.filePath} is out of sync with the live "${result.schema}" schema (${counts}). Run "pgcheck types --write" to update it.`;
}
