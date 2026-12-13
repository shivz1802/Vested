import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, openDb, type Db } from '../src/db/db.js';

// Runs on PGlite by default and on a real PostgreSQL server when TEST_DATABASE_URL is set (see docs/TEST_PLAN.md).
const APPEND_ONLY = ['agreement_versions', 'agreement_acceptances', 'incident_evidence', 'review_decisions', 'billing_ledger', 'audit_log'];

describe('database-level immutability', () => {
  let db: Db;
  beforeAll(async () => { db = await openDb({ memory: true }); await migrate(db); });
  afterAll(async () => { await db.close(); });

  it('audit_log rejects UPDATE, DELETE and TRUNCATE, and the row survives', async () => {
    await db.query(`INSERT INTO audit_log(actor,action,entity_type,entity_id) VALUES ('t','A','x','1')`);
    for (const sql of [`UPDATE audit_log SET action='tampered'`, 'DELETE FROM audit_log', 'TRUNCATE audit_log']) {
      await expect(db.query(sql), sql).rejects.toThrow(/append-only/);
    }
    expect((await db.query<any>('SELECT action FROM audit_log')).rows).toEqual([{ action: 'A' }]);
  });

  it.each(APPEND_ONLY)('%s cannot be truncated (also not via CASCADE)', async (table) => {
    // Plain TRUNCATE: refused either by our trigger or, for FK-referenced tables, by Postgres itself. CASCADE can only be stopped by our trigger.
    await expect(db.query(`TRUNCATE ${table}`)).rejects.toThrow(/append-only|referenced in a foreign key/);
    await expect(db.query(`TRUNCATE ${table} CASCADE`)).rejects.toThrow(/append-only/);
  });

  it('every append-only table has row-level and truncate guards installed', async () => {
    const r = await db.query<any>(`SELECT c.relname, t.tgtype FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE NOT t.tgisinternal AND t.tgfoid='forbid_mutation'::regproc`);
    for (const table of APPEND_ONLY) {
      const types = r.rows.filter((x: any) => x.relname === table).map((x: any) => Number(x.tgtype));
      expect(types.some((t: number) => (t & 1) === 1), `${table} row trigger`).toBe(true);      // FOR EACH ROW
      expect(types.some((t: number) => (t & 32) === 32), `${table} truncate trigger`).toBe(true); // TRUNCATE event
    }
  });
});
