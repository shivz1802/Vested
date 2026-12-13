import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

export interface Queryable { query<T = any>(sql: string, params?: any[]): Promise<{ rows: T[] }>; exec(sql: string): Promise<void>; }
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

async function pgliteDb(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite(dataDir);
  await pg.waitReady;
  return {
    query: (sql, params) => pg.query(sql, params) as any,
    exec: async (sql) => { await pg.exec(sql); },
    tx: (fn) => pg.transaction(async (t) => fn({ query: (s: string, p?: any[]) => t.query(s, p) as any, exec: async (s: string) => { await t.exec(s); } })),
    close: () => pg.close(),
  };
}

async function pgDb(url: string): Promise<Db> {
  const pg = (await import('pg')).default;
  const pool = new pg.Pool({ connectionString: url, max: 10, ssl: /sslmode=disable|localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: false } });
  return {
    query: (sql, params) => pool.query(sql, params) as any,
    exec: async (sql) => { await pool.query(sql); },
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await fn({ query: (s, p) => c.query(s, p) as any, exec: async (s) => { await c.query(s); } });
        await c.query('COMMIT');
        return r;
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    },
    close: () => pool.end(),
  };
}

/** Test-only: a fresh, isolated database on a real Postgres server (TEST_DATABASE_URL = an admin connection). Dropped on close(). */
async function pgTestDb(adminUrl: string): Promise<Db> {
  const pg = (await import('pg')).default;
  const name = 'vested_t_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  const admin = new pg.Client({ connectionString: adminUrl }); await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  const u = new URL(adminUrl); u.pathname = '/' + name;
  const inner = await pgDb(u.toString());
  return { ...inner, async close() {
    await inner.close();
    const a = new pg.Client({ connectionString: adminUrl }); await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end();
  } };
}

export async function migrate(db: Db) {
  await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const dir = path.resolve(process.cwd(), 'migrations');
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const done = await db.query('SELECT 1 FROM schema_migrations WHERE name=$1', [f]);
    if (done.rows.length) continue;
    await db.tx(async (q) => {
      await q.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
      await q.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
    });
  }
}

/** Open a database. `memory` gives an isolated in-memory PGlite (tests). */
export async function openDb(opts: { memory?: boolean } = {}): Promise<Db> {
  let db: Db;
  if (opts.memory && process.env.TEST_DATABASE_URL) db = await pgTestDb(process.env.TEST_DATABASE_URL);
  else if (opts.memory) db = await pgliteDb();
  else if (config.databaseUrl) db = await pgDb(config.databaseUrl);
  else { fs.mkdirSync('.data', { recursive: true }); db = await pgliteDb('.data/pglite'); }
  await migrate(db);
  return db;
}
