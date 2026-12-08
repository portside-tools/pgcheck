import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { DiscoveredSqlFile, DiscoveredSqlSource, PgcheckDbOptions } from './types.js';

export function resolvePathInsideRoot(
  rootDir: string,
  candidatePath: string,
  label = 'Path',
): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(resolvedRoot, candidatePath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${label} escapes repository root: ${candidatePath}`);
  }
  if (existsSync(resolvedRoot) && existsSync(resolvedTarget)) {
    const realRoot = realpathSync(resolvedRoot);
    const realTarget = realpathSync(resolvedTarget);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error(`${label} resolves outside repository root: ${candidatePath}`);
    }
  }
  return resolvedTarget;
}

function toPosixRelative(rootDir: string, absolutePath: string): string {
  return path.relative(rootDir, absolutePath).split(path.sep).join('/');
}

function listSqlFilesInDir(rootDir: string, dirPath: string): DiscoveredSqlFile[] {
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    return [];
  }

  return readdirSync(dirPath)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => {
      const absolutePath = path.join(dirPath, file);
      return {
        name: file,
        relativePath: toPosixRelative(rootDir, absolutePath),
        absolutePath,
      };
    });
}

function listPrismaMigrations(rootDir: string, prismaDir: string): DiscoveredSqlFile[] {
  if (!existsSync(prismaDir) || !statSync(prismaDir).isDirectory()) {
    return [];
  }

  const dirs = readdirSync(prismaDir)
    .filter((entry) => statSync(path.join(prismaDir, entry)).isDirectory())
    .sort();

  const files: DiscoveredSqlFile[] = [];
  for (const dir of dirs) {
    const migrationFile = path.join(prismaDir, dir, 'migration.sql');
    if (existsSync(migrationFile)) {
      files.push({
        name: `${dir}/migration.sql`,
        relativePath: toPosixRelative(rootDir, migrationFile),
        absolutePath: migrationFile,
      });
    }
  }
  return files;
}

function filterUpTo(files: DiscoveredSqlFile[], upTo?: string): DiscoveredSqlFile[] {
  if (!upTo) return files;
  return files.filter((file) => file.name <= upTo || file.name.startsWith(upTo));
}

/**
 * Auto-discovers SQL migration or schema files in a repository.
 * Search order: explicit sqlPaths/migrationsDir -> supabase/migrations -> supabase/schema.sql
 * -> prisma/migrations -> drizzle/ -> migrations/ -> db/migrations/.
 */
export function discoverSqlSource(options: PgcheckDbOptions = {}): DiscoveredSqlSource {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());

  if (options.sqlPaths && options.sqlPaths.length > 0) {
    const files: DiscoveredSqlFile[] = options.sqlPaths.map((p) => {
      const absolutePath = options.allowExternalPaths
        ? path.isAbsolute(p)
          ? path.resolve(p)
          : path.resolve(rootDir, p)
        : resolvePathInsideRoot(rootDir, p, 'SQL path');
      if (!existsSync(absolutePath)) {
        throw new Error(`SQL file not found: ${absolutePath}`);
      }
      return {
        name: path.basename(absolutePath),
        relativePath: toPosixRelative(rootDir, absolutePath),
        absolutePath,
      };
    });
    return { kind: 'explicit', rootDir, files: filterUpTo(files, options.upTo) };
  }

  if (options.migrationsDir) {
    const dirPath = options.allowExternalPaths
      ? path.isAbsolute(options.migrationsDir)
        ? path.resolve(options.migrationsDir)
        : path.resolve(rootDir, options.migrationsDir)
      : resolvePathInsideRoot(rootDir, options.migrationsDir, 'Migrations directory');
    const files = listSqlFilesInDir(rootDir, dirPath);
    if (files.length === 0) {
      throw new Error(`No .sql files found in directory: ${dirPath}`);
    }
    return { kind: 'explicit', rootDir, files: filterUpTo(files, options.upTo) };
  }

  const supabaseMigrationsDir = path.join(rootDir, 'supabase', 'migrations');
  const supabaseMigrations = listSqlFilesInDir(rootDir, supabaseMigrationsDir);
  if (supabaseMigrations.length > 0) {
    return {
      kind: 'supabase-migrations',
      rootDir,
      files: filterUpTo(supabaseMigrations, options.upTo),
    };
  }

  const supabaseSchemaFile = path.join(rootDir, 'supabase', 'schema.sql');
  if (existsSync(supabaseSchemaFile)) {
    return {
      kind: 'supabase-schema',
      rootDir,
      files: [
        {
          name: 'schema.sql',
          relativePath: toPosixRelative(rootDir, supabaseSchemaFile),
          absolutePath: supabaseSchemaFile,
        },
      ],
    };
  }

  const prismaMigrationsDir = path.join(rootDir, 'prisma', 'migrations');
  const prismaMigrations = listPrismaMigrations(rootDir, prismaMigrationsDir);
  if (prismaMigrations.length > 0) {
    return {
      kind: 'prisma-migrations',
      rootDir,
      files: filterUpTo(prismaMigrations, options.upTo),
    };
  }

  const drizzleDir = path.join(rootDir, 'drizzle');
  const drizzleMigrations = listSqlFilesInDir(rootDir, drizzleDir);
  if (drizzleMigrations.length > 0) {
    return {
      kind: 'drizzle-migrations',
      rootDir,
      files: filterUpTo(drizzleMigrations, options.upTo),
    };
  }

  for (const rel of ['migrations', path.join('db', 'migrations')]) {
    const candidate = path.join(rootDir, rel);
    const found = listSqlFilesInDir(rootDir, candidate);
    if (found.length > 0) {
      return {
        kind: 'migrations-dir',
        rootDir,
        files: filterUpTo(found, options.upTo),
      };
    }
  }

  throw new Error(
    `No SQL migrations or schema found under ${rootDir}. Checked supabase/migrations/, supabase/schema.sql, prisma/migrations/, drizzle/, migrations/, and db/migrations/.`,
  );
}
