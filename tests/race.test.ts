/**
 * Race tests (local only: in-process, against PGlite and, in CI, a real PostgreSQL 16 with a 10-connection pool).
 * Invariants: the ledger never exceeds the cap, there is exactly one charge per agreement, and Stripe's meter count
 * equals the ledger. Never point these at a deployed URL.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { ctx, Ctx, IDS, P, activeAgreement, incidentId, deliver, evt, ledgerNet } from './helpers.js';
import { demoAdvance } from '../src/services/demo.js';
import { submitReview } from '../src/services/reviews.js';
import { processOutbox } from '../src/services/billing.js';
import { closeAndCharge } from '../src/services/close.js';

let c: Ctx;
beforeEach(async () => { c = await ctx(); });
const agr = async (id: string) => (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];
const count = async (sql: string, args: any[] = []) => (await c.db.query<any>(sql, args)).rows[0].n as number;

async function decidedAtDay(day: number) {
  const a = await activeAgreement(c);
  await demoAdvance(c.db, a.id, 13);
  const inc = await incidentId(c);
  await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' });
  await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' });
  await demoAdvance(c.db, a.id, day);
  return a;
}
async function assertInvariants(a: { id: string; cust: string }) {
  const max = 300_000;
  const net = await ledgerNet(c, a.id);
  expect(net).toBeLessThanOrEqual(max);
  // At most one accrual per day and generation (no double-billing of a day).
  expect(await count(`SELECT count(*)::int n FROM (SELECT contract_day_id, generation FROM billing_ledger WHERE agreement_id=$1 AND entry_type='ACCRUAL' GROUP BY 1,2 HAVING count(*) > 1) x`, [a.id])).toBe(0);
  // Stripe's meter total equals what the ledger says was sent.
  const sentNet = await count(`SELECT COALESCE(SUM(CASE WHEN l.entry_type='ACCRUAL' THEN l.amount_cents ELSE -l.amount_cents END),0)::int n FROM billing_ledger l JOIN transactional_outbox o ON o.ledger_id=l.id WHERE l.agreement_id=$1 AND o.status='SENT'`, [a.id]);
  expect(await c.stripe.meterEventTotal(a.cust)).toBe(sentNet);
  expect(c.stripe.closed.filter((x: any) => x.customerId === a.cust).length).toBeLessThanOrEqual(1);
}

describe('races: Skip day, Send usage and Close and charge at the same time', () => {
  for (const round of [1, 2, 3]) {
    it(`round ${round}: cap holds, one charge, meter count == ledger`, async () => {
      const a = await decidedAtDay(29);
      const ada = await P(c, IDS.ada), priya = await P(c, IDS.priya);
      const results = await Promise.allSettled([
        demoAdvance(c.db, a.id, 30), demoAdvance(c.db, a.id, 30),
        processOutbox(c.db, c.stripe), processOutbox(c.db, c.stripe), processOutbox(c.db, c.stripe),
        closeAndCharge(c.db, c.stripe, ada, a.id), closeAndCharge(c.db, c.stripe, priya, a.id), closeAndCharge(c.db, c.stripe, priya, a.id),
      ]);
      // Anything that failed must have failed with a business answer (locked / already closing), never a crash.
      for (const r of results) if (r.status === 'rejected') expect(String(r.reason?.message)).toMatch(/locked|already|in progress|could not serialize|deadlock/i);
      await assertInvariants(a);
      // Settle and finish: exactly one charge in the end, for exactly the ledger amount.
      for (let i = 0; i < 3; i++) await processOutbox(c.db, c.stripe);
      if ((await agr(a.id)).final_payment === 'NONE') await closeAndCharge(c.db, c.stripe, ada, a.id);
      await Promise.allSettled([closeAndCharge(c.db, c.stripe, ada, a.id), closeAndCharge(c.db, c.stripe, priya, a.id)]);
      expect(c.stripe.closed.length).toBe(1);
      expect(await ledgerNet(c, a.id)).toBe(270_000);
      await assertInvariants(a);
    });
  }
});

describe('races: duplicate and concurrent Stripe webhooks for one invoice', () => {
  it('the final invoice is marked PAID once, audited once, notified once', async () => {
    const a = await decidedAtDay(30);
    for (let i = 0; i < 3; i++) await processOutbox(c.db, c.stripe);
    const r = await closeAndCharge(c.db, c.stripe, await P(c, IDS.ada), a.id);
    const obj = { id: r.final_invoice_id, customer: a.cust, status: 'paid', amount_paid: 270000, billing_reason: 'subscription_cancel', lines: { data: [] } };
    const same = evt(c, 'invoice.paid', obj);
    const results = await Promise.allSettled([deliver(c, same), deliver(c, same), deliver(c, same), deliver(c, evt(c, 'invoice.paid', obj)), deliver(c, evt(c, 'invoice.paid', obj)), deliver(c, same)]);
    // A delivery that lost a race may fail and is retried by Stripe; replay the failures like Stripe would.
    for (const x of results) if (x.status === 'rejected') await deliver(c, same).catch(() => {});
    const ag = await agr(a.id);
    expect(ag.final_payment).toBe('PAID'); expect(ag.final_amount_cents).toBe(270000);
    expect(await count(`SELECT count(*)::int n FROM audit_log WHERE action='FINAL_INVOICE_PAID' AND agreement_id=$1`, [a.id])).toBe(1);
    expect(await count(`SELECT count(*)::int n FROM notifications WHERE kind='INVOICE_PAID' AND agreement_id=$1`, [a.id])).toBe(2); // one per party
    expect(c.stripe.closed.length).toBe(1);
    await assertInvariants(a);
  });
});

describe('races: two reviewers vote at the same moment', () => {
  it('the decision is applied exactly once', async () => {
    const a = await activeAgreement(c);
    await demoAdvance(c.db, a.id, 13);
    const inc = await incidentId(c);
    const [g, m] = await Promise.allSettled([
      submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' }),
      submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' }),
    ]);
    expect([g.status, m.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await count(`SELECT count(*)::int n FROM audit_log WHERE action='REVIEW_RESOLVED' AND agreement_id=$1`, [a.id])).toBe(1);
    expect(await count(`SELECT count(*)::int n FROM contract_days WHERE agreement_id=$1 AND state='EXCLUDED_CONFIRMED_DEFECT'`, [a.id])).toBe(3);
    expect(await count(`SELECT count(*)::int n FROM notification_events WHERE event='DECISION_MADE' AND agreement_id=$1`, [a.id])).toBe(1);
  });
  it('the same reviewer double-clicking records one vote', async () => {
    const a = await activeAgreement(c);
    await demoAdvance(c.db, a.id, 13);
    const inc = await incidentId(c); const grace = await P(c, IDS.grace);
    const rs = await Promise.allSettled([1, 2, 3].map(() => submitReview(c.db, grace, { incidentId: inc, agreementId: a.id, outcome: 'NOT_COVERED' })));
    expect(rs.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(await count('SELECT count(*)::int n FROM review_decisions WHERE agreement_id=$1', [a.id])).toBe(1);
  });
});
