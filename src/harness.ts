import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { moddatetime } from '@electric-sql/pglite/contrib/moddatetime';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { unaccent } from '@electric-sql/pglite/contrib/unaccent';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { SUPABASE_BOOTSTRAP_SQL } from './bootstrap.js';
import { discoverSqlSource, resolvePathInsideRoot } from './discover.js';
import type {
  ColumnInfo,
  DiscoveredSqlSource,
  FunctionInfo,
  MigrationStepResult,
  PgRole,
  PgcheckDbOptions,
  PolicyInfo,
  QueryExecutor,
  RlsQueryCaseResult,
  RlsTableAudit,
  SchemaInspectionResult,
  SeedAuthUserInput,
  TableSchemaInfo,
  TestRlsQueriesOptions,
  TestRlsQueriesResult,
  VerifyMigrationsOptions,
  VerifyMigrationsResult,
} from './types.js';

export type { PGlite };
export * from './types.js';
export { discoverSqlSource } from './discover.js';
export { SUPABASE_BOOTSTRAP_SQL } from './bootstrap.js';
export { diffSchema, formatSchemaDiffMarkdown } from './diff.js';
export { checkTypesDrift, generateDatabaseTypes, mapPgTypeToTs } from './typegen.js';

const ALLOWED_ROLES = new Set<PgRole>(['anon', 'authenticated', 'service_role']);

export const KNOWN_HOSTED_EXTENSIONS = [
  'vector',
  'pgvector',
  'postgis',
  'pg_cron',
  'pg_net',
  'supabase_vault',
] as const;

const CREATE_EXTENSION_RE =
  /CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([A-Za-z0-9_$-]+))[^;]*;/gi;

function resolveIgnoredExtensions(ignoreExtensions?: string[] | boolean): Set<string> {
  if (!ignoreExtensions) return new Set();
  const list =
    ignoreExtensions === true ? [...KNOWN_HOSTED_EXTENSIONS] : ignoreExtensions;
  const set = new Set(list.map((ext) => ext.trim().toLowerCase()).filter(Boolean));
  if (set.has('pgvector')) set.add('vector');
  if (set.has('vector')) set.add('pgvector');
  return set;
}

function preprocessSqlForIgnoredExtensions(
  sql: string,
  ignored: Set<string>,
): { sql: string; skipped: string[] } {
  if (ignored.size === 0) {
    return { sql, skipped: [] };
  }
  const skipped: string[] = [];
  const processed = sql.replace(CREATE_EXTENSION_RE, (match, quoted?: string, bare?: string) => {
    const extName = (quoted ?? bare ?? '').trim();
    if (extName && ignored.has(extName.toLowerCase())) {
      skipped.push(extName);
      return `/* pgcheck: skipped CREATE EXTENSION ${extName} */`;
    }
    return match;
  });
  return { sql: processed, skipped };
}

class IsolateRollback extends Error {
  constructor(
    public readonly result: { rows: Record<string, unknown>[]; affectedRows?: number },
  ) {
    super('pgcheck isolate rollback');
  }
}

export interface CreatedPgcheckDb {
  db: PGlite;
  source: DiscoveredSqlSource;
  appliedFiles: string[];
}

function extractPgError(err: unknown): {
  message: string;
  detail?: string;
  hint?: string;
  position?: string;
} {
  if (err && typeof err === 'object') {
    const record = err as Record<string, unknown>;
    return {
      message: typeof record.message === 'string' ? record.message : String(err),
      detail: typeof record.detail === 'string' ? record.detail : undefined,
      hint: typeof record.hint === 'string' ? record.hint : undefined,
      position: typeof record.position === 'string' ? record.position : undefined,
    };
  }
  return { message: String(err) };
}

function newPgliteInstance(): PGlite {
  return new PGlite({
    extensions: {
      uuid_ossp,
      pgcrypto,
      pg_trgm,
      citext,
      unaccent,
      moddatetime,
    },
  });
}

/**
 * Creates an isolated in-memory PGlite database with Supabase stubs (by default)
 * and replays all discovered migrations/schema files.
 */
export async function createPgcheckDb(
  options: PgcheckDbOptions = {},
): Promise<CreatedPgcheckDb> {
  const source = discoverSqlSource(options);
  const ignored = resolveIgnoredExtensions(options.ignoreExtensions);
  const db = newPgliteInstance();

  try {
    if (options.supabaseStubs !== false) {
      await db.exec(SUPABASE_BOOTSTRAP_SQL);
    }

    const appliedFiles: string[] = [];
    for (const file of source.files) {
      const rawSql = readFileSync(file.absolutePath, 'utf8');
      const { sql } = preprocessSqlForIgnoredExtensions(rawSql, ignored);
      await db.exec(sql);
      appliedFiles.push(file.relativePath);
    }

    return { db, source, appliedFiles };
  } catch (err) {
    await db.close().catch(() => {});
    throw err;
  }
}

/**
 * Seeds a user into auth.users (triggering any handle_new_user() triggers).
 */
export async function seedAuthUser(
  db: PGlite,
  user: SeedAuthUserInput,
): Promise<void> {
  const metadata: Record<string, unknown> = {
    ...(user.metadata ?? {}),
  };
  if (user.displayName !== undefined && metadata.display_name === undefined) {
    metadata.display_name = user.displayName;
  }

  await db.query(
    `INSERT INTO auth.users (id, email, raw_user_meta_data, raw_app_meta_data, role)
     VALUES ($1::uuid, $2, $3::jsonb, $4::jsonb, $5)`,
    [
      user.id,
      user.email ?? null,
      JSON.stringify(metadata),
      JSON.stringify(user.appMetadata ?? {}),
      user.role ?? 'authenticated',
    ],
  );
}

/**
 * Runs a callback inside a transaction under the specified PostgreSQL role
 * with Supabase-compatible JWT request settings.
 */
export async function asRole<T>(
  db: PGlite,
  role: PgRole,
  fn: (tx: QueryExecutor) => Promise<T>,
  options?: {
    userId?: string;
    email?: string;
    jwtClaims?: Record<string, unknown>;
  },
): Promise<T> {
  if (!ALLOWED_ROLES.has(role)) {
    throw new Error(
      `Invalid role "${String(role)}". Expected one of: anon, authenticated, service_role.`,
    );
  }
  return db.transaction(async (tx) => {
    await tx.exec(`SET LOCAL ROLE ${role};`);

    const claims: Record<string, unknown> = {
      role,
      ...(options?.jwtClaims ?? {}),
    };
    if (options?.userId) claims.sub = options.userId;
    if (options?.email) claims.email = options.email;

    await tx.query(`SELECT set_config('request.jwt.claim.role', $1, true);`, [role]);
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true);`, [
      options?.userId ?? '',
    ]);
    await tx.query(`SELECT set_config('request.jwt.claim.email', $1, true);`, [
      options?.email ?? '',
    ]);
    await tx.query(`SELECT set_config('request.jwt.claims', $1, true);`, [
      JSON.stringify(claims),
    ]);

    return fn(tx as unknown as QueryExecutor);
  });
}

/** Runs a callback as an authenticated Supabase user with RLS enforced. */
export async function asAuthenticatedUser<T>(
  db: PGlite,
  userId: string,
  fn: (tx: QueryExecutor) => Promise<T>,
  options?: { email?: string; jwtClaims?: Record<string, unknown> },
): Promise<T> {
  return asRole(db, 'authenticated', fn, { userId, ...options });
}

/** Runs a callback as the unauthenticated Supabase `anon` role with RLS enforced. */
export async function asAnon<T>(
  db: PGlite,
  fn: (tx: QueryExecutor) => Promise<T>,
): Promise<T> {
  return asRole(db, 'anon', fn);
}

/** Runs a callback as `service_role` (bypasses RLS). */
export async function asServiceRole<T>(
  db: PGlite,
  fn: (tx: QueryExecutor) => Promise<T>,
): Promise<T> {
  return asRole(db, 'service_role', fn);
}

/**
 * Truncates all tables in `public` (and optionally `auth.users`) with CASCADE.
 * Handy for fast `beforeEach` resets in Vitest suites.
 */
export async function truncatePublicTables(
  db: PGlite,
  options?: { includeAuthUsers?: boolean },
): Promise<void> {
  const { rows } = await db.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  );

  const targets = rows.map((r) => `public."${r.tablename.replace(/"/g, '""')}"`);
  if (options?.includeAuthUsers !== false) {
    const authCheck = await db.query<{ exists: string | null }>(
      `SELECT to_regclass('auth.users')::text AS exists`,
    );
    if (authCheck.rows[0]?.exists) {
      targets.push('auth.users');
    }
  }

  if (targets.length > 0) {
    await db.exec(`TRUNCATE ${targets.join(', ')} RESTART IDENTITY CASCADE;`);
  }
}

/** Audits RLS enablement and policy counts across all tables in the target schema. */
export async function auditRls(db: PGlite, schema = 'public'): Promise<RlsTableAudit[]> {
  const tablesRes = await db.query<{
    table_name: string;
    rls_enabled: boolean;
    rls_forced: boolean;
  }>(
    `SELECT c.relname AS table_name,
            c.relrowsecurity AS rls_enabled,
            c.relforcerowsecurity AS rls_forced
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1
       AND c.relkind IN ('r', 'p')
     ORDER BY c.relname`,
    [schema],
  );

  const policiesRes = await db.query<{
    tablename: string;
    policyname: string;
  }>(
    `SELECT tablename, policyname
     FROM pg_policies
     WHERE schemaname = $1
     ORDER BY tablename, policyname`,
    [schema],
  );

  const policiesByTable = new Map<string, string[]>();
  for (const row of policiesRes.rows) {
    const list = policiesByTable.get(row.tablename) ?? [];
    list.push(row.policyname);
    policiesByTable.set(row.tablename, list);
  }

  return tablesRes.rows.map((row) => {
    const policies = policiesByTable.get(row.table_name) ?? [];
    return {
      schema,
      table: row.table_name,
      rlsEnabled: row.rls_enabled,
      rlsForced: row.rls_forced,
      policyCount: policies.length,
      policies,
    };
  });
}

/**
 * Replays all discovered migrations/schema in a fresh PGlite database, reporting
 * per-file execution results plus an RLS coverage audit and security checks.
 */
export async function verifyMigrations(
  options: VerifyMigrationsOptions = {},
): Promise<VerifyMigrationsResult> {
  const targetSchema = options.schema ?? 'public';
  const source = discoverSqlSource(options);
  const ignored = resolveIgnoredExtensions(options.ignoreExtensions);
  const db = newPgliteInstance();
  const steps: MigrationStepResult[] = [];
  const warnings: string[] = [...(source.warnings ?? [])];

  try {
    if (options.supabaseStubs !== false) {
      await db.exec(SUPABASE_BOOTSTRAP_SQL);
    }

    let ok = true;
    for (const file of source.files) {
      const start = Date.now();
      try {
        const rawSql = readFileSync(file.absolutePath, 'utf8');
        const { sql, skipped } = preprocessSqlForIgnoredExtensions(rawSql, ignored);
        for (const ext of skipped) {
          warnings.push(`Skipped CREATE EXTENSION "${ext}" in ${file.relativePath} (ignored extension).`);
        }
        await db.exec(sql);
        steps.push({
          name: file.name,
          relativePath: file.relativePath,
          ok: true,
          durationMs: Date.now() - start,
        });
      } catch (err) {
        ok = false;
        steps.push({
          name: file.name,
          relativePath: file.relativePath,
          ok: false,
          durationMs: Date.now() - start,
          error: extractPgError(err),
        });
        break;
      }
    }

    if (!ok) {
      await db.exec('ROLLBACK;').catch(() => {});
    }

    const rlsAudit = await auditRls(db, targetSchema);

    for (const table of rlsAudit) {
      if (!table.rlsEnabled) {
        warnings.push(`Table ${targetSchema}.${table.table} does NOT have RLS enabled.`);
      } else if (table.policyCount === 0) {
        warnings.push(
          `Table ${targetSchema}.${table.table} has RLS enabled but 0 policies (all non-bypass queries will be denied).`,
        );
      }
    }

    const unsafeFuncs = await db.query<{ name: string; arguments: string }>(
      `SELECT p.proname AS name,
              pg_get_function_identity_arguments(p.oid) AS arguments
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = $1
         AND p.prosecdef = true
         AND (
           p.proconfig IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%'
           )
         )
       ORDER BY p.proname`,
      [targetSchema],
    );

    for (const fn of unsafeFuncs.rows) {
      warnings.push(
        `Function ${targetSchema}.${fn.name}(${fn.arguments}) is SECURITY DEFINER without an explicit SET search_path.`,
      );
    }

    const permissivePolicies = await db.query<{
      tablename: string;
      policyname: string;
      cmd: string;
      roles: string[] | string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT tablename, policyname, cmd, roles, qual, with_check
       FROM pg_policies
       WHERE schemaname = $1
         AND (qual = 'true' OR with_check = 'true')
       ORDER BY tablename, policyname`,
      [targetSchema],
    );

    for (const p of permissivePolicies.rows) {
      const roles = Array.isArray(p.roles)
        ? p.roles
        : String(p.roles)
            .replace(/^\{|\}$/g, '')
            .split(',')
            .filter(Boolean);
      const cmdUpper = p.cmd.toUpperCase();
      const isWriteOrAll =
        cmdUpper === 'INSERT' ||
        cmdUpper === 'UPDATE' ||
        cmdUpper === 'DELETE' ||
        cmdUpper === 'ALL';
      const isPublicOrAppRole = roles.some(
        (r) => r === 'anon' || r === 'authenticated' || r === 'public',
      );
      const isAnonSelect =
        cmdUpper === 'SELECT' && (roles.includes('anon') || roles.includes('public'));

      if ((isWriteOrAll && isPublicOrAppRole) || isAnonSelect) {
        warnings.push(
          `Policy "${p.policyname}" on ${targetSchema}.${p.tablename} allows unrestricted ${p.cmd} access (true) for ${roles.join(', ')}.`,
        );
      }
    }

    return {
      ok,
      sourceKind: source.kind,
      rootDir: source.rootDir,
      totalFiles: source.files.length,
      appliedCount: steps.filter((s) => s.ok).length,
      steps,
      rlsAudit,
      warnings,
    };
  } finally {
    await db.close().catch(() => {});
  }
}

/**
 * Inspects the live PostgreSQL schema after replaying migrations:
 * tables, columns, RLS flags, policies, and public functions.
 */
export async function inspectSchema(
  options: PgcheckDbOptions & { table?: string; schema?: string } = {},
): Promise<SchemaInspectionResult> {
  const targetSchema = options.schema ?? 'public';
  const { db, source, appliedFiles } = await createPgcheckDb(options);

  try {
    const rlsRows = await auditRls(db, targetSchema);
    const filteredTables = options.table
      ? rlsRows.filter((t) => t.table === options.table)
      : rlsRows;

    const colsRes = await db.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      udt_name: string;
      udt_schema: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      options.table
        ? `SELECT table_name, column_name, data_type, udt_name, udt_schema, is_nullable, column_default
           FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = $2
           ORDER BY table_name, ordinal_position`
        : `SELECT table_name, column_name, data_type, udt_name, udt_schema, is_nullable, column_default
           FROM information_schema.columns
           WHERE table_schema = $1
           ORDER BY table_name, ordinal_position`,
      options.table ? [targetSchema, options.table] : [targetSchema],
    );

    const policiesRes = await db.query<{
      tablename: string;
      policyname: string;
      cmd: string;
      permissive: string;
      roles: string[] | string;
      qual: string | null;
      with_check: string | null;
    }>(
      options.table
        ? `SELECT tablename, policyname, cmd, permissive, roles, qual, with_check
           FROM pg_policies
           WHERE schemaname = $1 AND tablename = $2
           ORDER BY tablename, policyname`
        : `SELECT tablename, policyname, cmd, permissive, roles, qual, with_check
           FROM pg_policies
           WHERE schemaname = $1
           ORDER BY tablename, policyname`,
      options.table ? [targetSchema, options.table] : [targetSchema],
    );

    const funcsRows = options.table
      ? []
      : (
          await db.query<{
            name: string;
            arguments: string;
            full_arguments: string;
            return_type: string;
            security_definer: boolean;
          }>(
            `SELECT p.proname AS name,
                    pg_get_function_identity_arguments(p.oid) AS arguments,
                    pg_get_function_arguments(p.oid) AS full_arguments,
                    pg_get_function_result(p.oid) AS return_type,
                    p.prosecdef AS security_definer
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = $1
             ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)`,
            [targetSchema],
          )
        ).rows;

    const enumsRes = await db.query<{
      schema: string;
      name: string;
      label: string;
    }>(
      `SELECT n.nspname AS schema,
              t.typname AS name,
              e.enumlabel AS label
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       JOIN pg_enum e ON e.enumtypid = t.oid
       WHERE t.typtype = 'e'
         AND n.nspname NOT IN ('pg_catalog', 'information_schema')
       ORDER BY n.nspname, t.typname, e.enumsortorder`,
    );

    const enumMap = new Map<string, { schema: string; name: string; values: string[] }>();
    for (const row of enumsRes.rows) {
      const key = `${row.schema}.${row.name}`;
      let entry = enumMap.get(key);
      if (!entry) {
        entry = { schema: row.schema, name: row.name, values: [] };
        enumMap.set(key, entry);
      }
      entry.values.push(row.label);
    }

    const colsByTable = new Map<string, ColumnInfo[]>();
    for (const c of colsRes.rows) {
      const list = colsByTable.get(c.table_name) ?? [];
      list.push({
        name: c.column_name,
        dataType: c.data_type,
        udtName: c.udt_name,
        udtSchema: c.udt_schema,
        nullable: c.is_nullable === 'YES',
        defaultValue: c.column_default,
      });
      colsByTable.set(c.table_name, list);
    }

    const policiesByTable = new Map<string, PolicyInfo[]>();
    for (const p of policiesRes.rows) {
      const list = policiesByTable.get(p.tablename) ?? [];
      const roles = Array.isArray(p.roles)
        ? p.roles
        : String(p.roles)
            .replace(/^\{|\}$/g, '')
            .split(',')
            .filter(Boolean);
      list.push({
        name: p.policyname,
        command: p.cmd,
        permissive: p.permissive,
        roles,
        using: p.qual,
        withCheck: p.with_check,
      });
      policiesByTable.set(p.tablename, list);
    }

    const tables: TableSchemaInfo[] = filteredTables.map((t) => ({
      schema: t.schema,
      name: t.table,
      rlsEnabled: t.rlsEnabled,
      rlsForced: t.rlsForced,
      columns: colsByTable.get(t.table) ?? [],
      policies: policiesByTable.get(t.table) ?? [],
    }));

    const functions: FunctionInfo[] = funcsRows.map((f) => ({
      schema: targetSchema,
      name: f.name,
      arguments: f.arguments,
      fullArguments: f.full_arguments,
      returnType: f.return_type,
      securityDefiner: f.security_definer,
    }));

    return {
      sourceKind: source.kind,
      rootDir: source.rootDir,
      appliedFiles,
      tables,
      functions,
      enums: Array.from(enumMap.values()),
    };
  } finally {
    await db.close().catch(() => {});
  }
}

/**
 * Replays migrations, optionally seeds auth users and SQL, then executes one or more
 * queries under specified Supabase roles (`anon`, `authenticated`, `service_role`).
 */
export async function testRlsQueries(
  options: TestRlsQueriesOptions,
): Promise<TestRlsQueriesResult> {
  const { db, source, appliedFiles } = await createPgcheckDb(options);

  try {
    if (options.users && options.users.length > 0) {
      for (const user of options.users) {
        await seedAuthUser(db, user);
      }
    }

    if (options.seedFile) {
      const seedPath = options.allowExternalPaths
        ? path.isAbsolute(options.seedFile)
          ? path.resolve(options.seedFile)
          : path.resolve(source.rootDir, options.seedFile)
        : resolvePathInsideRoot(source.rootDir, options.seedFile, 'Seed file');
      if (!seedPath.toLowerCase().endsWith('.sql')) {
        throw new Error(`Seed file must have a .sql extension: ${options.seedFile}`);
      }
      await db.exec(readFileSync(seedPath, 'utf8'));
    }

    if (options.seedSql) {
      await db.exec(options.seedSql);
    }

    const results: RlsQueryCaseResult[] = [];
    for (const q of options.queries) {
      try {
        let res: { rows: Record<string, unknown>[]; affectedRows?: number };
        try {
          res = await asRole(
            db,
            q.role,
            async (tx) => {
              const queryRes = await tx.query(q.sql, q.params);
              if (options.isolate) {
                throw new IsolateRollback(queryRes);
              }
              return queryRes;
            },
            {
              userId: q.userId,
              email: q.email,
              jwtClaims: q.jwtClaims,
            },
          );
        } catch (err) {
          if (err instanceof IsolateRollback) {
            res = err.result;
          } else {
            throw err;
          }
        }
        results.push({
          label: q.label,
          role: q.role,
          userId: q.userId,
          ok: true,
          rowCount: res.rows.length,
          rows: res.rows,
        });
      } catch (err) {
        results.push({
          label: q.label,
          role: q.role,
          userId: q.userId,
          ok: false,
          rowCount: 0,
          rows: [],
          error: extractPgError(err).message,
        });
      }
    }

    return {
      ok: results.every((r) => r.ok),
      sourceKind: source.kind,
      appliedFiles,
      results,
    };
  } finally {
    await db.close().catch(() => {});
  }
}
