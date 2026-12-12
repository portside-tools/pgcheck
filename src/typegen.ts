import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolvePathInsideRoot } from './discover.js';
import { inspectSchema } from './harness.js';
import type {
  CheckTypesDriftOptions,
  CheckTypesDriftResult,
  GenerateDatabaseTypesOptions,
  GenerateDatabaseTypesResult,
} from './types.js';

const DEFAULT_TYPE_FILE_CANDIDATES = [
  'types/database.ts',
  'src/types/database.ts',
  'lib/database.types.ts',
  'src/lib/database.types.ts',
] as const;

const STRING_PG_TYPES = new Set([
  'uuid',
  'text',
  'character varying',
  'character',
  'varchar',
  'char',
  'bpchar',
  'name',
  'citext',
  'date',
  'time',
  'timetz',
  'interval',
  'inet',
  'cidr',
  'macaddr',
  'bytea',
]);

const NUMBER_PG_TYPES = new Set([
  'smallint',
  'integer',
  'int2',
  'int4',
  'bigint',
  'int8',
  'numeric',
  'decimal',
  'real',
  'double precision',
  'float4',
  'float8',
]);

const BOOLEAN_PG_TYPES = new Set(['boolean', 'bool']);

const JSON_PG_TYPES = new Set(['json', 'jsonb']);

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function formatPropertyKey(name: string): string {
  return IDENTIFIER_RE.test(name) ? name : JSON.stringify(name);
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n/g, '\n');
}

function toPosixRelative(rootDir: string, absolutePath: string): string {
  return path.relative(rootDir, absolutePath).split(path.sep).join('/');
}

function wrapArrayType(tsType: string): string {
  const needsParens =
    tsType.includes('|') ||
    tsType.includes('&') ||
    (tsType.includes(' ') && !tsType.startsWith('Database['));
  return needsParens ? `(${tsType})[]` : `${tsType}[]`;
}

/**
 * Maps a PostgreSQL column type name (as reported by information_schema or SQL DDL)
 * to its Supabase-compatible TypeScript representation.
 */
export function mapPgTypeToTs(
  pgType: string,
  enums?: ReadonlyMap<string, string>,
): string {
  const trimmed = pgType.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === 'array') {
    return 'unknown[]';
  }

  if (normalized.endsWith('[]')) {
    const inner = trimmed.slice(0, -2).trim();
    return wrapArrayType(mapPgTypeToTs(inner, enums));
  }

  if (normalized.startsWith('_') && normalized.length > 1) {
    const inner = trimmed.slice(1).trim();
    return wrapArrayType(mapPgTypeToTs(inner, enums));
  }

  const base = normalized.replace(/\(.*\)$/, '').replace(/"/g, '').trim();

  if (enums) {
    const direct = enums.get(base) ?? enums.get(trimmed.toLowerCase());
    if (direct) return direct;
    if (base.includes('.')) {
      const shortName = base.split('.').pop()!;
      const shortMatch = enums.get(shortName);
      if (shortMatch) return shortMatch;
    }
  }

  const unqualified = base.includes('.') ? base.split('.').pop()! : base;

  if (
    STRING_PG_TYPES.has(unqualified) ||
    unqualified.startsWith('timestamp') ||
    unqualified.startsWith('time ')
  ) {
    return 'string';
  }

  if (NUMBER_PG_TYPES.has(unqualified)) {
    return 'number';
  }

  if (BOOLEAN_PG_TYPES.has(unqualified)) {
    return 'boolean';
  }

  if (JSON_PG_TYPES.has(unqualified)) {
    return 'Json';
  }

  return 'unknown';
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "'" && !inDouble) {
      if (inSingle && input[i + 1] === "'") {
        current += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
    } else if (!inSingle && !inDouble) {
      if (ch === '(') depth++;
      else if (ch === ')' && depth > 0) depth--;
      else if (ch === ',' && depth === 0) {
        if (current.trim()) parts.push(current.trim());
        current = '';
        continue;
      }
      current += ch;
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function stripDefaultClause(argStr: string): { body: string; hasDefault: boolean } {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i]!;
    if (ch === "'" && !inDouble) {
      if (inSingle && argStr[i + 1] === "'") {
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '(') depth++;
      else if (ch === ')' && depth > 0) depth--;
      else if (depth === 0) {
        const rest = argStr.slice(i);
        const match = /^(?:\s+DEFAULT\s+|\s*=\s*)/i.exec(rest);
        if (match) {
          return { body: argStr.slice(0, i).trim(), hasDefault: true };
        }
      }
    }
  }
  return { body: argStr.trim(), hasDefault: false };
}

function parseFunctionArgs(
  fullArgs: string,
  enums: ReadonlyMap<string, string>,
): Array<{ name: string; type: string; optional: boolean }> {
  if (!fullArgs.trim()) return [];

  const parts = splitTopLevelCommas(fullArgs);
  const result: Array<{ name: string; type: string; optional: boolean }> = [];
  let unnamedIdx = 0;

  for (const part of parts) {
    const { body, hasDefault } = stripDefaultClause(part);
    let rest = body;

    const modeMatch = /^(INOUT|OUT|IN|VARIADIC)\s+/i.exec(rest);
    if (modeMatch) {
      const mode = modeMatch[1]!.toUpperCase();
      if (mode === 'OUT') {
        continue;
      }
      rest = rest.slice(modeMatch[0].length).trim();
    }

    let argName: string;
    let pgType: string;

    if (rest.startsWith('"')) {
      const endQuote = rest.indexOf('"', 1);
      if (endQuote !== -1) {
        argName = rest.slice(1, endQuote);
        pgType = rest.slice(endQuote + 1).trim();
      } else {
        argName = `arg${unnamedIdx++}`;
        pgType = rest;
      }
    } else if (mapPgTypeToTs(rest, enums) !== 'unknown') {
      argName = `arg${unnamedIdx++}`;
      pgType = rest;
    } else {
      const wsIdx = rest.search(/\s/);
      if (wsIdx === -1) {
        argName = `arg${unnamedIdx++}`;
        pgType = rest;
      } else {
        argName = rest.slice(0, wsIdx);
        pgType = rest.slice(wsIdx + 1).trim();
      }
    }

    result.push({
      name: argName,
      type: mapPgTypeToTs(pgType, enums),
      optional: hasDefault,
    });
  }

  return result;
}

function mapSingleReturnType(
  pgType: string,
  schema: string,
  tableNames: ReadonlySet<string>,
  enums: ReadonlyMap<string, string>,
): string {
  const cleaned = pgType.trim().replace(/"/g, '');
  const schemaPrefix = `${schema}.`;
  const candidateTable = cleaned.startsWith(schemaPrefix)
    ? cleaned.slice(schemaPrefix.length)
    : cleaned;
  if (tableNames.has(candidateTable)) {
    return `Database[${JSON.stringify(schema)}]["Tables"][${JSON.stringify(candidateTable)}]["Row"]`;
  }
  return mapPgTypeToTs(pgType, enums);
}

function mapFunctionReturnType(
  returnType: string,
  schema: string,
  tableNames: ReadonlySet<string>,
  enums: ReadonlyMap<string, string>,
): string {
  const trimmed = returnType.trim();
  const lower = trimmed.toLowerCase();

  if (lower === 'void') return 'undefined';
  if (lower === 'trigger') return 'unknown';
  if (lower === 'record') return 'Record<string, unknown>';

  if (lower.startsWith('setof ')) {
    const inner = trimmed.slice(6).trim();
    return wrapArrayType(mapSingleReturnType(inner, schema, tableNames, enums));
  }

  if (lower.startsWith('table(') && trimmed.endsWith(')')) {
    const inner = trimmed.slice(6, -1).trim();
    if (!inner) return 'Record<string, unknown>[]';
    const cols = splitTopLevelCommas(inner).map((colDef) => {
      const trimmedCol = colDef.trim();
      if (trimmedCol.startsWith('"')) {
        const endQuote = trimmedCol.indexOf('"', 1);
        if (endQuote !== -1) {
          const name = trimmedCol.slice(1, endQuote);
          const type = trimmedCol.slice(endQuote + 1).trim();
          return `${formatPropertyKey(name)}: ${mapPgTypeToTs(type, enums)}`;
        }
      }
      const wsIdx = trimmedCol.search(/\s/);
      if (wsIdx === -1) return `value: ${mapPgTypeToTs(trimmedCol, enums)}`;
      const name = trimmedCol.slice(0, wsIdx);
      const type = trimmedCol.slice(wsIdx + 1).trim();
      return `${formatPropertyKey(name)}: ${mapPgTypeToTs(type, enums)}`;
    });
    return `{ ${cols.join('; ')} }[]`;
  }

  return mapSingleReturnType(trimmed, schema, tableNames, enums);
}

/**
 * Replays migrations in PGlite via `inspectSchema` and emits deterministic,
 * Supabase-compatible TypeScript `Database` types.
 */
export async function generateDatabaseTypes(
  options: GenerateDatabaseTypesOptions = {},
): Promise<GenerateDatabaseTypesResult> {
  const schema = options.schema ?? 'public';
  const inspection = await inspectSchema({ ...options, schema });

  const tables = [...inspection.tables].sort((a, b) => a.name.localeCompare(b.name));
  const tableNames = new Set(tables.map((t) => t.name));

  const allEnums = inspection.enums ?? [];
  const schemaEnums = allEnums
    .filter((e) => e.schema === schema)
    .sort((a, b) => a.name.localeCompare(b.name));

  const enumLookup = new Map<string, string>();
  for (const e of allEnums) {
    const tsRef =
      e.schema === schema
        ? `Database[${JSON.stringify(schema)}]["Enums"][${JSON.stringify(e.name)}]`
        : e.values.length > 0
          ? e.values.map((v) => JSON.stringify(v)).join(' | ')
          : 'never';
    enumLookup.set(`${e.schema}.${e.name}`.toLowerCase(), tsRef);
    if (e.schema === schema || !enumLookup.has(e.name.toLowerCase())) {
      enumLookup.set(e.name.toLowerCase(), tsRef);
    }
  }

  const functionsByName = new Map<string, typeof inspection.functions>();
  for (const fn of inspection.functions) {
    const list = functionsByName.get(fn.name) ?? [];
    list.push(fn);
    functionsByName.set(fn.name, list);
  }
  const uniqueFunctionNames = Array.from(functionsByName.keys()).sort((a, b) =>
    a.localeCompare(b),
  );

  const resolveColTsType = (col: {
    dataType: string;
    udtName?: string;
    udtSchema?: string;
  }): string => {
    if (col.udtName) {
      if (col.dataType === 'ARRAY' || col.udtName.startsWith('_')) {
        return mapPgTypeToTs(col.udtName, enumLookup);
      }
      if (col.dataType === 'USER-DEFINED') {
        const qualified = col.udtSchema ? `${col.udtSchema}.${col.udtName}` : col.udtName;
        const resolved = mapPgTypeToTs(qualified, enumLookup);
        if (resolved !== 'unknown') return resolved;
      }
    }
    return mapPgTypeToTs(col.dataType, enumLookup);
  };

  const lines: string[] = [
    '// Generated by @saksia/pgcheck — do not edit manually.',
    '',
    'export type Json =',
    '  | string',
    '  | number',
    '  | boolean',
    '  | null',
    '  | { [key: string]: Json | undefined }',
    '  | Json[];',
    '',
    'export interface Database {',
    `  ${formatPropertyKey(schema)}: {`,
  ];

  if (tables.length === 0) {
    lines.push('    Tables: {};');
  } else {
    lines.push('    Tables: {');
    for (const table of tables) {
      lines.push(`      ${formatPropertyKey(table.name)}: {`);

      // Row
      lines.push('        Row: {');
      for (const col of table.columns) {
        const tsType = resolveColTsType(col);
        const typeExpr = col.nullable ? `${tsType} | null` : tsType;
        lines.push(`          ${formatPropertyKey(col.name)}: ${typeExpr};`);
      }
      lines.push('        };');

      // Insert
      lines.push('        Insert: {');
      for (const col of table.columns) {
        const tsType = resolveColTsType(col);
        const optional = col.nullable || col.defaultValue !== null ? '?' : '';
        const typeExpr = col.nullable ? `${tsType} | null` : tsType;
        lines.push(`          ${formatPropertyKey(col.name)}${optional}: ${typeExpr};`);
      }
      lines.push('        };');

      // Update
      lines.push('        Update: {');
      for (const col of table.columns) {
        const tsType = resolveColTsType(col);
        const typeExpr = col.nullable ? `${tsType} | null` : tsType;
        lines.push(`          ${formatPropertyKey(col.name)}?: ${typeExpr};`);
      }
      lines.push('        };');

      lines.push('      };');
    }
    lines.push('    };');
  }

  if (uniqueFunctionNames.length === 0) {
    lines.push('    Functions: {};');
  } else {
    lines.push('    Functions: {');
    for (const fnName of uniqueFunctionNames) {
      const overloads = [...(functionsByName.get(fnName) ?? [])].sort((a, b) =>
        a.arguments.localeCompare(b.arguments),
      );
      const formatOverload = (fn: (typeof overloads)[number]) => {
        const parsedArgs = parseFunctionArgs(fn.fullArguments ?? fn.arguments, enumLookup);
        const argsType =
          parsedArgs.length === 0
            ? 'Record<string, never>'
            : `{ ${parsedArgs
                .map((a) => `${formatPropertyKey(a.name)}${a.optional ? '?' : ''}: ${a.type}`)
                .join('; ')} }`;
        const returnsType = mapFunctionReturnType(
          fn.returnType,
          schema,
          tableNames,
          enumLookup,
        );
        return { argsType, returnsType };
      };

      if (overloads.length === 1) {
        const { argsType, returnsType } = formatOverload(overloads[0]!);
        lines.push(`      ${formatPropertyKey(fnName)}: {`);
        lines.push(`        Args: ${argsType};`);
        lines.push(`        Returns: ${returnsType};`);
        lines.push('      };');
      } else {
        lines.push(`      ${formatPropertyKey(fnName)}:`);
        for (let idx = 0; idx < overloads.length; idx++) {
          const { argsType, returnsType } = formatOverload(overloads[idx]!);
          const isLast = idx === overloads.length - 1;
          lines.push('        | {');
          lines.push(`            Args: ${argsType};`);
          lines.push(`            Returns: ${returnsType};`);
          lines.push(isLast ? '          };' : '          }');
        }
      }
    }
    lines.push('    };');
  }

  if (schemaEnums.length === 0) {
    lines.push('    Enums: {};');
  } else {
    lines.push('    Enums: {');
    for (const en of schemaEnums) {
      const union =
        en.values.length > 0 ? en.values.map((v) => JSON.stringify(v)).join(' | ') : 'never';
      lines.push(`      ${formatPropertyKey(en.name)}: ${union};`);
    }
    lines.push('    };');
  }

  lines.push('  };');
  lines.push('}');
  lines.push('');

  return {
    schema,
    tableCount: tables.length,
    functionCount: uniqueFunctionNames.length,
    code: lines.join('\n'),
  };
}

function detectTargetTypesFile(rootDir: string, explicitFilePath?: string): string {
  if (explicitFilePath) {
    return resolvePathInsideRoot(rootDir, explicitFilePath, 'Types file');
  }

  for (const candidate of DEFAULT_TYPE_FILE_CANDIDATES) {
    const resolved = resolvePathInsideRoot(rootDir, candidate, 'Types file');
    if (existsSync(resolved)) {
      return resolved;
    }
  }

  return resolvePathInsideRoot(rootDir, DEFAULT_TYPE_FILE_CANDIDATES[0], 'Types file');
}

function writeFileAtomically(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    writeFileSync(tempPath, content, 'utf8');
    renameSync(tempPath, targetPath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

/**
 * Generates live TypeScript Database types and compares them against the repository's
 * target types file (or writes the file atomically when `write: true`).
 */
export async function checkTypesDrift(
  options: CheckTypesDriftOptions = {},
): Promise<CheckTypesDriftResult> {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const targetAbsolutePath = detectTargetTypesFile(rootDir, options.filePath);
  const relativeFilePath = toPosixRelative(rootDir, targetAbsolutePath);

  const generated = await generateDatabaseTypes({
    ...options,
    rootDir,
  });

  if (options.write) {
    writeFileAtomically(targetAbsolutePath, generated.code);
    return {
      inSync: true,
      wrote: true,
      exists: true,
      filePath: relativeFilePath,
      schema: generated.schema,
      tableCount: generated.tableCount,
      functionCount: generated.functionCount,
      code: generated.code,
    };
  }

  const exists = existsSync(targetAbsolutePath);
  const inSync =
    exists &&
    normalizeLineEndings(readFileSync(targetAbsolutePath, 'utf8')) ===
      normalizeLineEndings(generated.code);

  return {
    inSync,
    wrote: false,
    exists,
    filePath: relativeFilePath,
    schema: generated.schema,
    tableCount: generated.tableCount,
    functionCount: generated.functionCount,
    code: generated.code,
  };
}
