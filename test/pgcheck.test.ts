import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  asAnon,
  asAuthenticatedUser,
  asRole,
  asServiceRole,
  checkTypesDrift,
  createPgcheckDb,
  diffSchema,
  discoverSqlSource,
  formatSchemaDiffMarkdown,
  generateDatabaseTypes,
  inspectSchema,
  mapPgTypeToTs,
  seedAuthUser,
  testRlsQueries,
  truncatePublicTables,
  verifyMigrations,
} from '../src/harness.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  formatVerifyReport,
  parseDiffArgs,
  parseInspectArgs,
  parseQueryArgs,
  parseTypesArgs,
  parseVerifyArgs,
  shouldFailVerify,
} from '../src/cli.js';
import { createPgcheckServer } from '../src/server.js';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

const SAMPLE_MIGRATION = `
CREATE TABLE public.notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  body text NOT NULL
);

ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Owner can read own notes"
  ON public.notes FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Owner can insert own notes"
  ON public.notes FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE TABLE public.unprotected_logs (
  id serial PRIMARY KEY,
  msg text NOT NULL
);
`;

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pgcheck-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('discoverSqlSource', () => {
  it('discovers supabase/migrations/*.sql in sorted order', () => {
    const root = makeTempRepo();
    const migDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(path.join(migDir, '0002_second.sql'), 'SELECT 2;');
    writeFileSync(path.join(migDir, '0001_first.sql'), 'SELECT 1;');

    const source = discoverSqlSource({ rootDir: root });
    expect(source.kind).toBe('supabase-migrations');
    expect(source.files.map((f) => f.name)).toEqual(['0001_first.sql', '0002_second.sql']);
  });

  it('falls back to supabase/schema.sql when migrations folder is absent', () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(path.join(sbDir, 'schema.sql'), SAMPLE_MIGRATION);

    const source = discoverSqlSource({ rootDir: root });
    expect(source.kind).toBe('supabase-schema');
    expect(source.files.map((f) => f.relativePath)).toEqual(['supabase/schema.sql']);
  });

  it('discovers prisma/migrations/*/migration.sql', () => {
    const root = makeTempRepo();
    const m1 = path.join(root, 'prisma', 'migrations', '20260101_init');
    mkdirSync(m1, { recursive: true });
    writeFileSync(path.join(m1, 'migration.sql'), 'CREATE TABLE public.items (id int PRIMARY KEY);');

    const source = discoverSqlSource({ rootDir: root });
    expect(source.kind).toBe('prisma-migrations');
    expect(source.files.map((f) => f.name)).toEqual(['20260101_init/migration.sql']);
  });

  it('discovers drizzle/*.sql in sorted order', () => {
    const root = makeTempRepo();
    const drizzleDir = path.join(root, 'drizzle');
    mkdirSync(drizzleDir, { recursive: true });
    writeFileSync(path.join(drizzleDir, '0001_add_col.sql'), 'ALTER TABLE public.items ADD COLUMN title text;');
    writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'CREATE TABLE public.items (id int PRIMARY KEY);');

    const source = discoverSqlSource({ rootDir: root });
    expect(source.kind).toBe('drizzle-migrations');
    expect(source.files.map((f) => f.name)).toEqual(['0000_init.sql', '0001_add_col.sql']);
  });

  it('includes prefix-matching files when upTo is a prefix like "0001"', () => {
    const root = makeTempRepo();
    const migDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(path.join(migDir, '0001_init.sql'), 'SELECT 1;');
    writeFileSync(path.join(migDir, '0002_second.sql'), 'SELECT 2;');

    const source = discoverSqlSource({ rootDir: root, upTo: '0001' });
    expect(source.files.map((f) => f.name)).toEqual(['0001_init.sql']);
  });
});

describe('verifyMigrations & inspectSchema', () => {
  it('replays migrations and flags public tables without RLS', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(path.join(sbDir, 'schema.sql'), SAMPLE_MIGRATION);

    const result = await verifyMigrations({ rootDir: root });
    expect(result.ok).toBe(true);
    expect(result.appliedCount).toBe(1);
    expect(result.rlsAudit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: 'notes', rlsEnabled: true, policyCount: 2 }),
        expect.objectContaining({ table: 'unprotected_logs', rlsEnabled: false, policyCount: 0 }),
      ]),
    );
    expect(result.warnings).toContain('Table public.unprotected_logs does NOT have RLS enabled.');
    expect(shouldFailVerify(result, false)).toBe(false);
    expect(shouldFailVerify(result, true)).toBe(true);
  });

  it('reports exact failing migration file on broken SQL', async () => {
    const root = makeTempRepo();
    const migDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(path.join(migDir, '0001_ok.sql'), 'CREATE TABLE public.a (id int PRIMARY KEY);');
    writeFileSync(path.join(migDir, '0002_bad.sql'), 'CREATE TABLE public.b (id nonexistent_type);');

    const result = await verifyMigrations({ rootDir: root });
    expect(result.ok).toBe(false);
    expect(result.appliedCount).toBe(1);
    expect(result.steps[1]?.name).toBe('0002_bad.sql');
    expect(result.steps[1]?.ok).toBe(false);
    expect(result.steps[1]?.error?.message).toMatch(/nonexistent_type/i);
  });

  it('inspects live tables, columns, and RLS policies', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(path.join(sbDir, 'schema.sql'), SAMPLE_MIGRATION);

    const schema = await inspectSchema({ rootDir: root, table: 'notes' });
    expect(schema.tables).toHaveLength(1);
    expect(schema.tables[0]?.columns.map((c) => c.name)).toEqual(['id', 'user_id', 'body']);
    expect(schema.tables[0]?.policies.map((p) => p.name)).toEqual([
      'Owner can insert own notes',
      'Owner can read own notes',
    ]);
  });

  it('warns on SECURITY DEFINER functions without SET search_path and overly permissive RLS policies', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(
      path.join(sbDir, 'schema.sql'),
      `
CREATE TABLE public.docs (
  id serial PRIMARY KEY,
  body text NOT NULL
);
ALTER TABLE public.docs ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Open write for authenticated"
  ON public.docs FOR INSERT
  TO authenticated
  WITH CHECK (true);

CREATE POLICY "Anon read all"
  ON public.docs FOR SELECT
  TO anon
  USING (true);

CREATE POLICY "Authenticated read all"
  ON public.docs FOR SELECT
  TO authenticated
  USING (true);

CREATE FUNCTION public.unsafe_admin_fn(target_id int)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
AS $$ SELECT 1; $$;

CREATE FUNCTION public.hardened_admin_fn(target_id int)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$ SELECT 1; $$;
`,
    );

    const result = await verifyMigrations({ rootDir: root });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContain(
      'Function public.unsafe_admin_fn(target_id integer) is SECURITY DEFINER without an explicit SET search_path.',
    );
    expect(result.warnings.some((w) => w.includes('hardened_admin_fn'))).toBe(false);
    expect(result.warnings).toContain(
      'Policy "Open write for authenticated" on public.docs allows unrestricted INSERT access (true) for authenticated.',
    );
    expect(result.warnings).toContain(
      'Policy "Anon read all" on public.docs allows unrestricted SELECT access (true) for anon.',
    );
    expect(result.warnings.some((w) => w.includes('Authenticated read all'))).toBe(false);
  });
});

describe('RLS harness & testRlsQueries', () => {
  it('enforces RLS isolation across owner, stranger, anon, and service_role', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(path.join(sbDir, 'schema.sql'), SAMPLE_MIGRATION);

    const { db } = await createPgcheckDb({ rootDir: root });
    try {
      await seedAuthUser(db, { id: USER_A, email: 'a@example.com', displayName: 'Alice' });
      await seedAuthUser(db, { id: USER_B, email: 'b@example.com', displayName: 'Bob' });

      await asAuthenticatedUser(db, USER_A, (tx) =>
        tx.query('INSERT INTO public.notes (user_id, body) VALUES ($1::uuid, $2)', [
          USER_A,
          'Alice secret',
        ]),
      );

      const ownerRead = await asAuthenticatedUser(db, USER_A, (tx) =>
        tx.query<{ body: string }>('SELECT body FROM public.notes'),
      );
      expect(ownerRead.rows).toEqual([{ body: 'Alice secret' }]);

      const strangerRead = await asAuthenticatedUser(db, USER_B, (tx) =>
        tx.query<{ body: string }>('SELECT body FROM public.notes'),
      );
      expect(strangerRead.rows).toEqual([]);

      const anonRead = await asAnon(db, (tx) =>
        tx.query<{ body: string }>('SELECT body FROM public.notes'),
      );
      expect(anonRead.rows).toEqual([]);

      const serviceRead = await asServiceRole(db, (tx) =>
        tx.query<{ body: string }>('SELECT body FROM public.notes'),
      );
      expect(serviceRead.rows).toEqual([{ body: 'Alice secret' }]);

      await truncatePublicTables(db);
      const afterTruncate = await asServiceRole(db, (tx) =>
        tx.query('SELECT * FROM public.notes'),
      );
      expect(afterTruncate.rows).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it('runs multi-actor assertions via testRlsQueries', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(path.join(sbDir, 'schema.sql'), SAMPLE_MIGRATION);

    const res = await testRlsQueries({
      rootDir: root,
      users: [
        { id: USER_A, email: 'a@example.com' },
        { id: USER_B, email: 'b@example.com' },
      ],
      seedSql: `INSERT INTO public.notes (user_id, body) VALUES ('${USER_A}', 'private');`,
      queries: [
        { label: 'owner sees row', role: 'authenticated', userId: USER_A, sql: 'SELECT body FROM public.notes' },
        { label: 'stranger sees nothing', role: 'authenticated', userId: USER_B, sql: 'SELECT body FROM public.notes' },
        { label: 'anon sees nothing', role: 'anon', sql: 'SELECT body FROM public.notes' },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.results[0]?.rowCount).toBe(1);
    expect(res.results[1]?.rowCount).toBe(0);
    expect(res.results[2]?.rowCount).toBe(0);
  });

  it('rejects invalid roles at runtime in asRole', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(path.join(sbDir, 'schema.sql'), SAMPLE_MIGRATION);

    const { db } = await createPgcheckDb({ rootDir: root });
    try {
      await expect(
        asRole(db, 'postgres; DROP TABLE public.notes; --' as never, (tx) => tx.query('SELECT 1')),
      ).rejects.toThrow(/Invalid role/i);
    } finally {
      await db.close();
    }
  });

  it('rolls back write queries when isolate: true is set on testRlsQueries', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(path.join(sbDir, 'schema.sql'), SAMPLE_MIGRATION);

    const res = await testRlsQueries({
      rootDir: root,
      isolate: true,
      users: [{ id: USER_A, email: 'a@example.com' }],
      queries: [
        {
          label: 'insert rolled back',
          role: 'authenticated',
          userId: USER_A,
          sql: `INSERT INTO public.notes (user_id, body) VALUES ('${USER_A}', 'ephemeral') RETURNING body`,
        },
        {
          label: 'subsequent read sees 0 rows',
          role: 'authenticated',
          userId: USER_A,
          sql: 'SELECT body FROM public.notes',
        },
      ],
    });

    expect(res.ok).toBe(true);
    expect(res.results[0]?.rows).toEqual([{ body: 'ephemeral' }]);
    expect(res.results[1]?.rowCount).toBe(0);
  });
});

describe('CLI arg parsing', () => {
  it('parses verify, inspect, and query flags cleanly', () => {
    expect(parseVerifyArgs(['--dir', './app', '--strict', '--json'])).toEqual({
      rootDir: './app',
      strict: true,
      json: true,
    });
    expect(parseInspectArgs(['--table', 'notes', '--json'])).toEqual({
      table: 'notes',
      json: true,
    });
    expect(parseQueryArgs(['--sql', 'SELECT 1', '--as', USER_A])).toMatchObject({
      sql: 'SELECT 1',
      role: 'authenticated',
      userId: USER_A,
    });
    expect(parseQueryArgs(['--sql', 'SELECT 1', '--as', 'anon'])).toMatchObject({
      sql: 'SELECT 1',
      role: 'anon',
      userId: undefined,
    });
    expect(parseQueryArgs(['--sql', '-- comment\nSELECT 1', '--as', 'authenticated'])).toMatchObject({
      sql: '-- comment\nSELECT 1',
      role: 'authenticated',
      userId: undefined,
    });
    expect(parseDiffArgs(['--dir', './app', '--base', 'main', '--schema', 'public', '--json'])).toEqual({
      rootDir: './app',
      baseRef: 'main',
      schema: 'public',
      json: true,
    });
    expect(
      parseTypesArgs([
        '--dir',
        './app',
        '--file',
        'src/types/database.ts',
        '--schema',
        'public',
        '--write',
        '--check',
        '--json',
      ]),
    ).toEqual({
      rootDir: './app',
      filePath: 'src/types/database.ts',
      schema: 'public',
      write: true,
      check: true,
      json: true,
    });
  });
});

describe('diffSchema', () => {
  it('diffs working-tree migrations against a base git ref', async () => {
    const root = makeTempRepo();
    const migDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(migDir, { recursive: true });

    const initialMigration = `
CREATE TABLE public.notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  body text NOT NULL
);
`;
    writeFileSync(path.join(migDir, '0001_init.sql'), initialMigration, 'utf8');

    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });

    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'pgcheck-test']);
    git(['config', 'user.email', 'test@example.com']);
    git(['add', '.']);
    git(['commit', '-m', 'initial migration']);

    const secondMigration = `
ALTER TABLE public.notes ADD COLUMN title text;
ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Owner can read own notes"
  ON public.notes FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE TABLE public.tags (
  id serial PRIMARY KEY,
  label text NOT NULL
);
`;
    writeFileSync(path.join(migDir, '0002_add_tags_and_rls.sql'), secondMigration, 'utf8');

    const diff = await diffSchema({ rootDir: root, baseRef: 'main' });

    expect(diff.baseRef).toBe('main');
    expect(diff.schema).toBe('public');
    expect(diff.hasChanges).toBe(true);
    expect(diff.addedTables).toEqual(['tags']);
    expect(diff.droppedTables).toEqual([]);
    expect(diff.tableChanges).toHaveLength(1);
    expect(diff.tableChanges[0]?.table).toBe('notes');
    expect(diff.tableChanges[0]?.rlsChanged).toEqual({ from: false, to: true });
    expect(diff.tableChanges[0]?.addedColumns.map((c) => c.name)).toEqual(['title']);
    expect(diff.tableChanges[0]?.addedPolicies).toEqual(['Owner can read own notes']);

    const md = formatSchemaDiffMarkdown(diff);
    expect(md).toContain('public.tags');
    expect(md).toContain('RLS: OFF -> ON');
    expect(md).toContain('+ column `title`');
    expect(md).toContain('+ policy "Owner can read own notes"');
  });

  it('detects altered RLS policy USING body and throws on explicit missing baseRef', async () => {
    const root = makeTempRepo();
    const migDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(migDir, { recursive: true });

    const initialMigration = `
CREATE TABLE public.notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  body text NOT NULL
);
ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Owner can read own notes"
  ON public.notes FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);
`;
    writeFileSync(path.join(migDir, '0001_init.sql'), initialMigration, 'utf8');

    const git = (args: string[]) =>
      execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });

    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'pgcheck-test']);
    git(['config', 'user.email', 'test@example.com']);
    git(['add', '.']);
    git(['commit', '-m', 'initial']);

    const policyChange = `
DROP POLICY "Owner can read own notes" ON public.notes;
CREATE POLICY "Owner can read own notes"
  ON public.notes FOR SELECT
  TO authenticated
  USING (true);
`;
    writeFileSync(path.join(migDir, '0002_weaken_policy.sql'), policyChange, 'utf8');

    const diff = await diffSchema({ rootDir: root, baseRef: 'main' });
    expect(diff.hasChanges).toBe(true);
    expect(diff.tableChanges).toHaveLength(1);
    expect(diff.tableChanges[0]?.alteredPolicies).toHaveLength(1);
    expect(diff.tableChanges[0]?.alteredPolicies[0]?.name).toBe('Owner can read own notes');
    expect(diff.tableChanges[0]?.alteredPolicies[0]?.to.using).toBe('true');
    expect(formatSchemaDiffMarkdown(diff)).toContain('~ policy "Owner can read own notes" definition changed');

    await expect(diffSchema({ rootDir: root, baseRef: 'nonexistent-ref' })).rejects.toThrow(
      /Unable to resolve base git ref/i,
    );
  });
});

describe('typegen & checkTypesDrift', () => {
  it('maps PostgreSQL types to Supabase-compatible TypeScript types', () => {
    expect(mapPgTypeToTs('uuid')).toBe('string');
    expect(mapPgTypeToTs('character varying')).toBe('string');
    expect(mapPgTypeToTs('timestamp with time zone')).toBe('string');
    expect(mapPgTypeToTs('bytea')).toBe('string');
    expect(mapPgTypeToTs('integer')).toBe('number');
    expect(mapPgTypeToTs('numeric')).toBe('number');
    expect(mapPgTypeToTs('double precision')).toBe('number');
    expect(mapPgTypeToTs('boolean')).toBe('boolean');
    expect(mapPgTypeToTs('jsonb')).toBe('Json');
    expect(mapPgTypeToTs('ARRAY')).toBe('unknown[]');
    expect(mapPgTypeToTs('text[]')).toBe('string[]');
    expect(mapPgTypeToTs('_text')).toBe('string[]');
    expect(mapPgTypeToTs('_int4')).toBe('number[]');
    expect(mapPgTypeToTs('_uuid')).toBe('string[]');
    expect(mapPgTypeToTs('tsvector')).toBe('unknown');
  });

  it('generates Row, Insert, and Update types respecting nullability and defaults', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(
      path.join(sbDir, 'schema.sql'),
      `
CREATE TABLE public.articles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  subtitle text,
  views integer NOT NULL DEFAULT 0,
  published boolean NOT NULL DEFAULT false,
  metadata jsonb,
  tags text[] NOT NULL DEFAULT '{}'::text[],
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION public.publish_article(article_id uuid)
RETURNS void
LANGUAGE sql
AS $$ SELECT 1; $$;
`,
      'utf8',
    );

    const generated = await generateDatabaseTypes({ rootDir: root });
    expect(generated.schema).toBe('public');
    expect(generated.tableCount).toBe(1);
    expect(generated.functionCount).toBe(1);
    expect(generated.code).toContain('// Generated by @saksia/pgcheck — do not edit manually.');
    expect(generated.code).toContain('export type Json =');
    expect(generated.code).toContain('export interface Database {');

    // Row: nullable gets | null, non-nullable does not
    expect(generated.code).toContain(
      [
        '        Row: {',
        '          id: string;',
        '          title: string;',
        '          subtitle: string | null;',
        '          views: number;',
        '          published: boolean;',
        '          metadata: Json | null;',
        '          tags: string[];',
        '          created_at: string;',
        '        };',
      ].join('\n'),
    );

    // Insert: optional when nullable or has defaultValue; required only for non-null without default
    expect(generated.code).toContain(
      [
        '        Insert: {',
        '          id?: string;',
        '          title: string;',
        '          subtitle?: string | null;',
        '          views?: number;',
        '          published?: boolean;',
        '          metadata?: Json | null;',
        '          tags?: string[];',
        '          created_at?: string;',
        '        };',
      ].join('\n'),
    );

    // Update: all optional, nullable gets | null
    expect(generated.code).toContain(
      [
        '        Update: {',
        '          id?: string;',
        '          title?: string;',
        '          subtitle?: string | null;',
        '          views?: number;',
        '          published?: boolean;',
        '          metadata?: Json | null;',
        '          tags?: string[];',
        '          created_at?: string;',
        '        };',
      ].join('\n'),
    );

    expect(generated.code).toContain(
      [
        '      publish_article: {',
        '        Args: { article_id: string };',
        '        Returns: undefined;',
        '      };',
      ].join('\n'),
    );
  });

  it('resolves Postgres ENUMs, enum arrays, typed arrays, and overloaded/typed Functions (#5 & #6)', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(
      path.join(sbDir, 'schema.sql'),
      `
CREATE TYPE public.mood AS ENUM ('sad', 'ok', 'happy');

CREATE TABLE public.journal_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  current_mood public.mood NOT NULL,
  mood_history public.mood[] NOT NULL DEFAULT '{}'::public.mood[],
  scores integer[] NOT NULL DEFAULT '{}'::integer[]
);

CREATE FUNCTION public.ping()
RETURNS text
LANGUAGE sql
AS $$ SELECT 'pong'; $$;

CREATE FUNCTION public.greet(person text)
RETURNS text
LANGUAGE sql
AS $$ SELECT 'hi ' || person; $$;

CREATE FUNCTION public.greet(person text, times integer DEFAULT 1)
RETURNS text[]
LANGUAGE sql
AS $$ SELECT ARRAY[person]; $$;

CREATE FUNCTION public.list_entries()
RETURNS TABLE(id uuid, current_mood public.mood)
LANGUAGE sql
AS $$ SELECT id, current_mood FROM public.journal_entries; $$;
`,
      'utf8',
    );

    const generated = await generateDatabaseTypes({ rootDir: root });
    expect(generated.functionCount).toBe(3);

    expect(generated.code).toContain(
      [
        '    Enums: {',
        '      mood: "sad" | "ok" | "happy";',
        '    };',
      ].join('\n'),
    );

    expect(generated.code).toContain('current_mood: Database["public"]["Enums"]["mood"];');
    expect(generated.code).toContain('mood_history: Database["public"]["Enums"]["mood"][];');
    expect(generated.code).toContain('scores: number[];');

    expect(generated.code).toContain(
      [
        '      ping: {',
        '        Args: Record<string, never>;',
        '        Returns: string;',
        '      };',
      ].join('\n'),
    );

    expect(generated.code).toContain(
      [
        '      greet:',
        '        | {',
        '            Args: { person: string };',
        '            Returns: string;',
        '          }',
        '        | {',
        '            Args: { person: string; times?: number };',
        '            Returns: string[];',
        '          };',
      ].join('\n'),
    );

    expect(generated.code).toContain(
      'Returns: { id: string; current_mood: Database["public"]["Enums"]["mood"] }[];',
    );
  });

  it('writes types atomically, reports inSync, and detects drift after schema changes', async () => {
    const root = makeTempRepo();
    const migDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(
      path.join(migDir, '0001_init.sql'),
      `
CREATE TABLE public.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL
);
`,
      'utf8',
    );

    const beforeWrite = await checkTypesDrift({ rootDir: root });
    expect(beforeWrite.inSync).toBe(false);
    expect(beforeWrite.exists).toBe(false);
    expect(beforeWrite.wrote).toBe(false);
    expect(beforeWrite.filePath).toBe('types/database.ts');

    const written = await checkTypesDrift({ rootDir: root, write: true });
    expect(written.inSync).toBe(true);
    expect(written.wrote).toBe(true);
    expect(written.filePath).toBe('types/database.ts');
    expect(written.tableCount).toBe(1);

    const inSyncCheck = await checkTypesDrift({ rootDir: root });
    expect(inSyncCheck.inSync).toBe(true);
    expect(inSyncCheck.exists).toBe(true);
    expect(inSyncCheck.wrote).toBe(false);

    // Mutate schema with a new migration -> should detect drift
    writeFileSync(
      path.join(migDir, '0002_add_done.sql'),
      'ALTER TABLE public.tasks ADD COLUMN done boolean NOT NULL DEFAULT false;',
      'utf8',
    );

    const drifted = await checkTypesDrift({ rootDir: root });
    expect(drifted.inSync).toBe(false);
    expect(drifted.exists).toBe(true);
    expect(drifted.wrote).toBe(false);
    expect(drifted.code).toContain('done: boolean;');

    // Confines filePath inside rootDir
    await expect(
      checkTypesDrift({ rootDir: root, filePath: '../outside.ts' }),
    ).rejects.toThrow(/escapes repository root/i);
  });
});

describe('v0.4.x bug fixes', () => {
  it('emits security warning for FOR SELECT TO public USING (true)', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(
      path.join(sbDir, 'schema.sql'),
      `
CREATE TABLE public.public_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL
);
ALTER TABLE public.public_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Anyone can read public items"
  ON public.public_items FOR SELECT
  TO public
  USING (true);
`,
      'utf8',
    );

    const result = await verifyMigrations({ rootDir: root });
    expect(result.ok).toBe(true);
    expect(result.warnings.some((w) => w.includes('Anyone can read public items'))).toBe(true);
  });

  it('parses --schema flag in parseVerifyArgs', () => {
    expect(parseVerifyArgs(['--schema', 'app', '--strict', '--json'])).toEqual({
      schema: 'app',
      strict: true,
      json: true,
    });
  });

  it('uses actual schema name in formatVerifyReport', () => {
    const report = formatVerifyReport({
      ok: true,
      sourceKind: 'supabase-schema',
      rootDir: '/tmp/repo',
      totalFiles: 1,
      appliedCount: 1,
      steps: [
        {
          name: 'schema.sql',
          relativePath: 'supabase/schema.sql',
          ok: true,
          durationMs: 12,
        },
      ],
      rlsAudit: [
        {
          schema: 'app',
          table: 'widgets',
          rlsEnabled: true,
          rlsForced: false,
          policyCount: 1,
          policies: ['widgets_select'],
        },
      ],
      warnings: [],
    });

    expect(report).toContain('RLS Audit (app schema):');
    expect(report).toContain('[RLS ON ] app.widgets (1 policy)');
    expect(report).not.toContain('public');
  });
});

describe('pgcheck MCP server compact output', () => {
  it('returns minified JSON, omits check_types code when inSync/wrote, and caps test_rls_query rows', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(
      path.join(sbDir, 'schema.sql'),
      `
CREATE TABLE public.numbers (
  n int PRIMARY KEY
);
`,
      'utf8',
    );

    const server = createPgcheckServer(root);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const verifyRes = await client.callTool({
        name: 'verify_migrations',
        arguments: { rootDir: root },
      });
      const verifyText = (verifyRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(verifyText).not.toContain('\n  ');
      expect(JSON.parse(verifyText).ok).toBe(true);

      const queryRes = await client.callTool({
        name: 'test_rls_query',
        arguments: {
          rootDir: root,
          maxRows: 3,
          queries: [
            {
              role: 'service_role',
              sql: 'SELECT generate_series(1, 5) AS n',
            },
          ],
        },
      });
      const queryText = (queryRes.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(queryText).not.toContain('\n  ');
      const queryParsed = JSON.parse(queryText);
      expect(queryParsed.results[0].rows).toHaveLength(3);
      expect(queryParsed.results[0].truncated).toBe(true);
      expect(queryParsed.results[0].totalRows).toBe(5);

      const driftRes = await client.callTool({
        name: 'check_types',
        arguments: { rootDir: root },
      });
      const driftParsed = JSON.parse(
        (driftRes.content as Array<{ type: string; text: string }>)[0]!.text,
      );
      expect(driftParsed.inSync).toBe(false);
      expect(typeof driftParsed.code).toBe('string');

      const writeRes = await client.callTool({
        name: 'check_types',
        arguments: { rootDir: root, write: true },
      });
      const writeParsed = JSON.parse(
        (writeRes.content as Array<{ type: string; text: string }>)[0]!.text,
      );
      expect(writeParsed.wrote).toBe(true);
      expect(writeParsed.code).toBeUndefined();

      const syncRes = await client.callTool({
        name: 'check_types',
        arguments: { rootDir: root },
      });
      const syncParsed = JSON.parse(
        (syncRes.content as Array<{ type: string; text: string }>)[0]!.text,
      );
      expect(syncParsed.inSync).toBe(true);
      expect(syncParsed.code).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('rejects multi-repo container directories without project markers (#12)', async () => {
    const containerDir = makeTempRepo();
    mkdirSync(path.join(containerDir, 'repo-a'), { recursive: true });
    mkdirSync(path.join(containerDir, 'repo-b'), { recursive: true });

    const server = createPgcheckServer(containerDir);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await client.callTool({
        name: 'verify_migrations',
        arguments: { rootDir: containerDir },
      });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
      expect(text).toContain('does not appear to be a project repository root');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('v0.4.1 issue coverage (#7, #8, #9, #10, #11)', () => {
  it('skips CREATE EXTENSION for ignored extensions in verifyMigrations and parses --ignore-extensions (#7)', async () => {
    const root = makeTempRepo();
    const migDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(
      path.join(migDir, '0001_ext.sql'),
      `
CREATE EXTENSION IF NOT EXISTS "vector" WITH SCHEMA "extensions";
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE TABLE public.docs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL
);
ALTER TABLE public.docs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "docs_read" ON public.docs FOR SELECT TO authenticated USING (true);
`,
      'utf8',
    );

    const parsed = parseVerifyArgs(['--ignore-extensions', 'vector,pg_cron']);
    expect(parsed.ignoreExtensions).toEqual(['vector', 'pg_cron']);

    const res = await verifyMigrations({ rootDir: root, ignoreExtensions: true });
    expect(res.ok).toBe(true);
    expect(res.appliedCount).toBe(1);
    expect(res.warnings.some((w) => w.includes('Skipped CREATE EXTENSION "vector"'))).toBe(true);
    expect(res.warnings.some((w) => w.includes('Skipped CREATE EXTENSION "pg_cron"'))).toBe(true);
  });

  it('runs rlsAudit and security warnings on tables created before a failing migration (#8)', async () => {
    const root = makeTempRepo();
    const migDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(migDir, { recursive: true });
    writeFileSync(
      path.join(migDir, '0001_ok.sql'),
      `CREATE TABLE public.early_table (id int PRIMARY KEY);`,
      'utf8',
    );
    writeFileSync(
      path.join(migDir, '0002_fail.sql'),
      `CREATE TABLE public.broken (id INVALID_TYPE_XYZ);`,
      'utf8',
    );

    const res = await verifyMigrations({ rootDir: root });
    expect(res.ok).toBe(false);
    expect(res.appliedCount).toBe(1);
    expect(res.rlsAudit.map((t) => t.table)).toEqual(['early_table']);
    expect(res.warnings.some((w) => w.includes('early_table does NOT have RLS enabled'))).toBe(true);
  });

  it('emits a warning when multiple SQL migration directories exist (#11)', async () => {
    const root = makeTempRepo();
    const sbDir = path.join(root, 'supabase', 'migrations');
    const prismaDir = path.join(root, 'prisma', 'migrations', '20260101_init');
    mkdirSync(sbDir, { recursive: true });
    mkdirSync(prismaDir, { recursive: true });
    writeFileSync(path.join(sbDir, '0001_init.sql'), 'CREATE TABLE public.a (id int PRIMARY KEY);');
    writeFileSync(path.join(prismaDir, 'migration.sql'), 'CREATE TABLE public.b (id int PRIMARY KEY);');

    const source = discoverSqlSource({ rootDir: root });
    expect(source.kind).toBe('supabase-migrations');
    expect(source.warnings?.[0]).toContain('Multiple SQL migration directories detected');
    expect(source.warnings?.[0]).toContain('supabase/migrations');
    expect(source.warnings?.[0]).toContain('prisma/migrations');

    const verifyRes = await verifyMigrations({ rootDir: root });
    expect(verifyRes.warnings.some((w) => w.includes('Multiple SQL migration directories detected'))).toBe(true);
  });

  it('supports migrationsDir, sqlPaths, upTo, and 0-SQL-file working trees in diffSchema (#9 & #10)', async () => {
    const root = makeTempRepo();
    execFileSync('git', ['init', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });

    const customDir = path.join(root, 'custom', 'sql');
    mkdirSync(customDir, { recursive: true });
    writeFileSync(path.join(customDir, '0001_a.sql'), 'CREATE TABLE public.alpha (id int PRIMARY KEY);');
    writeFileSync(path.join(customDir, '0002_b.sql'), 'CREATE TABLE public.beta (id int PRIMARY KEY);');

    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: root });

    // #9: upTo filters out 0002_b.sql in working tree vs full main
    const upToDiff = await diffSchema({
      rootDir: root,
      migrationsDir: 'custom/sql',
      upTo: '0001',
    });
    expect(upToDiff.hasChanges).toBe(false);

    // #9: sqlPaths
    const sqlPathsDiff = await diffSchema({
      rootDir: root,
      sqlPaths: ['custom/sql/0001_a.sql'],
    });
    expect(sqlPathsDiff.hasChanges).toBe(false);

    // #10: 0-SQL-file working tree reports dropped tables instead of throwing
    rmSync(customDir, { recursive: true, force: true });
    const sbDir = path.join(root, 'supabase', 'migrations');
    mkdirSync(sbDir, { recursive: true });
    writeFileSync(path.join(sbDir, '0001_init.sql'), 'CREATE TABLE public.gamma (id int PRIMARY KEY);');
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['commit', '-m', 'add supabase'], { cwd: root });

    rmSync(sbDir, { recursive: true, force: true });
    const emptyDiff = await diffSchema({ rootDir: root, baseRef: 'HEAD' });
    expect(emptyDiff.hasChanges).toBe(true);
    expect(emptyDiff.droppedTables).toEqual(['gamma']);
  });
});
