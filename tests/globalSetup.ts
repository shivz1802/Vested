// When TEST_DATABASE_URL points at a real PostgreSQL server, every test gets its own throwaway database (vested_t_*).
// Many tests never close theirs, so drop whatever is left before and after the run. No-op on the default in-process PGlite.
async function dropTestDatabases() {
  const url = process.env.TEST_DATABASE_URL; if (!url) return;
  const pg = (await import('pg')).default;
  const admin = new pg.Client({ connectionString: url }); await admin.connect();
  try {
    const { rows } = await admin.query(`SELECT datname FROM pg_database WHERE datname LIKE 'vested\\_t\\_%'`);
    for (const r of rows) await admin.query(`DROP DATABASE IF EXISTS "${r.datname}" WITH (FORCE)`);
  } finally { await admin.end(); }
}
export default async function setup() { await dropTestDatabases(); return dropTestDatabases; }
