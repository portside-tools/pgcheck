export type SqlSourceKind =
  | 'supabase-migrations'
  | 'supabase-schema'
  | 'prisma-migrations'
  | 'drizzle-migrations'
  | 'migrations-dir'
  | 'explicit';

export interface DiscoveredSqlFile {
  name: string;
  relativePath: string;
  absolutePath: string;
}

export interface DiscoveredSqlSource {
  kind: SqlSourceKind;
  rootDir: string;
  files: DiscoveredSqlFile[];
  warnings?: string[];
}

export interface PgcheckDbOptions {
  /** Repository root directory (defaults to process.cwd()). */
  rootDir?: string;
  /** Explicit directory containing .sql files (overrides auto-discovery). */
  migrationsDir?: string;
  /** Explicit list of SQL file paths (relative to rootDir or absolute). */
  sqlPaths?: string[];
  /** Only apply migration files whose name is <= this prefix. */
  upTo?: string;
  /** Include Supabase auth & storage schema stubs (defaults to true). */
  supabaseStubs?: boolean;
  /** Allow explicit migrationsDir or sqlPaths outside rootDir (defaults to false). */
  allowExternalPaths?: boolean;
  /** Extension names (or `true` for known hosted-only extensions) whose CREATE EXTENSION statements are skipped during PGlite replay. */
  ignoreExtensions?: string[] | boolean;
}

export interface VerifyMigrationsOptions extends PgcheckDbOptions {
  /** Target PostgreSQL schema to audit for RLS coverage (defaults to 'public'). */
  schema?: string;
}

export interface SeedAuthUserInput {
  id: string;
  email?: string;
  displayName?: string;
  metadata?: Record<string, unknown>;
  appMetadata?: Record<string, unknown>;
  role?: string;
}

export type PgRole = 'anon' | 'authenticated' | 'service_role';

export interface QueryExecutor {
  query: <R = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: R[]; affectedRows?: number }>;
  exec: (sql: string) => Promise<unknown>;
}

export interface RlsTableAudit {
  schema: string;
  table: string;
  rlsEnabled: boolean;
  rlsForced: boolean;
  policyCount: number;
  policies: string[];
}

export interface MigrationStepResult {
  name: string;
  relativePath: string;
  ok: boolean;
  durationMs: number;
  error?: {
    message: string;
    detail?: string;
    hint?: string;
    position?: string;
  };
}

export interface VerifyMigrationsResult {
  ok: boolean;
  sourceKind: SqlSourceKind;
  rootDir: string;
  totalFiles: number;
  appliedCount: number;
  steps: MigrationStepResult[];
  rlsAudit: RlsTableAudit[];
  warnings: string[];
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  udtName?: string;
  udtSchema?: string;
  nullable: boolean;
  defaultValue: string | null;
}

export interface EnumInfo {
  schema: string;
  name: string;
  values: string[];
}

export interface PolicyInfo {
  name: string;
  command: string;
  permissive: string;
  roles: string[];
  using: string | null;
  withCheck: string | null;
}

export interface TableSchemaInfo {
  schema: string;
  name: string;
  rlsEnabled: boolean;
  rlsForced: boolean;
  columns: ColumnInfo[];
  policies: PolicyInfo[];
}

export interface FunctionInfo {
  schema: string;
  name: string;
  arguments: string;
  fullArguments?: string;
  returnType: string;
  securityDefiner: boolean;
}

export interface SchemaInspectionResult {
  sourceKind: SqlSourceKind;
  rootDir: string;
  appliedFiles: string[];
  tables: TableSchemaInfo[];
  functions: FunctionInfo[];
  enums?: EnumInfo[];
}

export interface RlsQueryCase {
  label?: string;
  role: PgRole;
  userId?: string;
  email?: string;
  jwtClaims?: Record<string, unknown>;
  sql: string;
  params?: unknown[];
}

export interface RlsQueryCaseResult {
  label?: string;
  role: PgRole;
  userId?: string;
  ok: boolean;
  rowCount: number;
  rows: Record<string, unknown>[];
  error?: string;
}

export interface TestRlsQueriesOptions extends PgcheckDbOptions {
  users?: SeedAuthUserInput[];
  seedSql?: string;
  seedFile?: string;
  /** When true, each query runs in a rolled-back transaction so writes do not leak to later queries. */
  isolate?: boolean;
  queries: RlsQueryCase[];
}

export interface TestRlsQueriesResult {
  ok: boolean;
  sourceKind: SqlSourceKind;
  appliedFiles: string[];
  results: RlsQueryCaseResult[];
}

export interface DiffSchemaOptions {
  /** Repository root directory (defaults to process.cwd()). */
  rootDir?: string;
  /** Base git ref to diff against (defaults to 'main', falling back to 'HEAD'). */
  baseRef?: string;
  /** Target PostgreSQL schema (defaults to 'public'). */
  schema?: string;
  /** Explicit directory containing .sql files (overrides auto-discovery). */
  migrationsDir?: string;
  /** Explicit list of SQL file paths (relative to rootDir or absolute). */
  sqlPaths?: string[];
  /** Only apply migration files whose name is <= this prefix. */
  upTo?: string;
  /** Include Supabase auth & storage schema stubs (defaults to true). */
  supabaseStubs?: boolean;
  /** Allow explicit migrationsDir or sqlPaths outside rootDir (defaults to false). */
  allowExternalPaths?: boolean;
}

export interface AlteredColumnDiff {
  name: string;
  fromType: string;
  toType: string;
  fromNullable: boolean;
  toNullable: boolean;
  fromDefault?: string | null;
  toDefault?: string | null;
}

export interface AlteredPolicyDiff {
  name: string;
  from: PolicyInfo;
  to: PolicyInfo;
}

export interface AlteredFunctionDiff {
  signature: string;
  fromReturnType: string;
  toReturnType: string;
  fromSecurityDefiner: boolean;
  toSecurityDefiner: boolean;
}

export interface TableSchemaDiff {
  table: string;
  rlsChanged?: { from: boolean; to: boolean };
  rlsForcedChanged?: { from: boolean; to: boolean };
  addedColumns: ColumnInfo[];
  droppedColumns: string[];
  alteredColumns: AlteredColumnDiff[];
  addedPolicies: string[];
  droppedPolicies: string[];
  alteredPolicies: AlteredPolicyDiff[];
}

export interface SchemaDiffResult {
  baseRef: string;
  schema: string;
  hasChanges: boolean;
  addedTables: string[];
  droppedTables: string[];
  tableChanges: TableSchemaDiff[];
  addedFunctions: string[];
  droppedFunctions: string[];
  alteredFunctions: AlteredFunctionDiff[];
}

export interface GenerateDatabaseTypesOptions extends PgcheckDbOptions {
  /** Target PostgreSQL schema (defaults to 'public'). */
  schema?: string;
}

export interface GenerateDatabaseTypesResult {
  schema: string;
  tableCount: number;
  functionCount: number;
  code: string;
}

export interface CheckTypesDriftOptions extends GenerateDatabaseTypesOptions {
  /** Target TypeScript file path (relative to rootDir or absolute within rootDir). */
  filePath?: string;
  /** When true, write generated types to disk atomically. */
  write?: boolean;
}

export interface CheckTypesDriftResult {
  inSync: boolean;
  wrote: boolean;
  exists: boolean;
  filePath: string;
  schema: string;
  tableCount: number;
  functionCount: number;
  code: string;
}
