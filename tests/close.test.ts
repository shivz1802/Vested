import { describe, it, expect, beforeEach } from 'vitest';
import { ctx, Ctx, IDS, DEMO_TERMS, P, activeAgreement, incidentId, deliver, evt } from './helpers.js';
import { demoAdvance, demoFixDeployed } from '../src/services/demo.js';
import { submitReview } from '../src/services/reviews.js';
import { processOutbox } from '../src/services/billing.js';
import { runAccrual } from '../src/services/accrual.js';
import { closeAndCharge, closeStatus, voteUnknownDay } from '../src/services/close.js';

let c: Ctx;
beforeEach(async () => { c = await ctx(); });
const agr = async (id: string) => (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];

async function toEnd(covered = true) {
  const a = await activeAgreement(c);
  await demoAdvance(c.db, a.id, 13);
  const inc = await incidentId(c);
  const outcome = covered ? 'CONFIRMED_COVERED_DEFECT' : 'NOT_COVERED';
  await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: a.id, outcome });
  await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: a.id, outcome });
  await demoAdvance(c.db, a.id, 30);
  await processOutbox(c.db, c.stripe); await processOutbox(c.db, c.stripe);
  return a;
}

describe('V2 Close and charge', () => {
  it('is locked while the window is not over', async () => {
    const a = await activeAgreement(c); await demoAdvance(c.db, a.id, 5);
    await expect(closeAndCharge(c.db, c.stripe, await P(c, IDS.ada), a.id)).rejects.toThrow(/locked/);
    expect(c.stripe.closed.length).toBe(0);
  });
  it('is locked while an incident is undecided', async () => {
    const a = await activeAgreement(c); await demoAdvance(c.db, a.id, 13); await demoAdvance(c.db, a.id, 30);
    const st = await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(st.can_close).toBe(false);
  });
  it('is locked until Stripe count equals the ledger (never fabricates a match)', async () => {
    const a = await toEnd();
    const orig = c.stripe.meterEventTotal.bind(c.stripe);
    c.stripe.meterEventTotal = async (cu: string) => (await orig(cu)) - 10000; // Stripe still counting
    const st = await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(st.can_close).toBe(false); expect(st.reasons.join()).toMatch(/Waiting for Stripe/);
    await expect(closeAndCharge(c.db, c.stripe, await P(c, IDS.ada), a.id)).rejects.toThrow(/locked/);
  });
  it('covered defect: $2,700 charged once; PAID only after the matching invoice.paid webhook; $0 invoice ignored', async () => {
    const a = await toEnd(true);
    const st = await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(st.can_close).toBe(true); expect(st.ledger_cents).toBe(270000);
    const r = await closeAndCharge(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(c.stripe.closed.length).toBe(1);
    expect((await agr(a.id)).final_payment).toBe('CLOSING');            // not Paid yet
    await expect(closeAndCharge(c.db, c.stripe, await P(c, IDS.ada), a.id)).rejects.toThrow(); // no double charge
    expect(c.stripe.closed.length).toBe(1);
    await deliver(c, evt(c, 'invoice.paid', { id: 'in_setup0', customer: a.cust, status: 'paid', amount_paid: 0, amount_due: 0, billing_reason: 'subscription_create', lines: { data: [] } }));
    expect((await agr(a.id)).final_payment).toBe('CLOSING');            // $0 setup invoice can't mark Paid
    await deliver(c, evt(c, 'invoice.paid', { id: 'in_other', customer: a.cust, status: 'paid', amount_paid: 500, billing_reason: 'manual', lines: { data: [] } }));
    expect((await agr(a.id)).final_payment).toBe('CLOSING');            // wrong invoice can't mark Paid
    await deliver(c, evt(c, 'invoice.paid', { id: r.final_invoice_id, customer: a.cust, status: 'paid', amount_paid: 270000, billing_reason: 'subscription_cancel', lines: { data: [] } }));
    const ag = await agr(a.id); expect(ag.final_payment).toBe('PAID'); expect(ag.final_amount_cents).toBe(270000);
  });
  it('failed card: invoice.payment_failed -> FAILED, earnings still owed', async () => {
    const a = await toEnd(true); c.stripe.closeStatus = 'open';
    const r = await closeAndCharge(c.db, c.stripe, await P(c, IDS.priya), a.id);
    await deliver(c, evt(c, 'invoice.payment_failed', { id: r.final_invoice_id, customer: a.cust, status: 'open', amount_due: 270000, billing_reason: 'subscription_cancel', lines: { data: [] } }));
    expect((await agr(a.id)).final_payment).toBe('FAILED');
  });
  it('not covered: all 30 days billed = $3,000', async () => {
    const a = await toEnd(false);
    const st = await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(st.ledger_cents).toBe(300000); expect(st.can_close).toBe(true);
  });
  it('V2 90-second script: skip to 10 -> $800 earned, incident, 2 votes, skip 3 days, Fix deployed, skip to end -> $2,700 -> charge', async () => {
    const a = await activeAgreement(c, { health_criteria: { ...DEMO_TERMS().health_criteria, grace_hours: 24 } });
    await demoAdvance(c.db, a.id, 10, { autoFix: false, atDayStart: true }); await processOutbox(c.db, c.stripe);
    const ledger = async () => (await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id)).ledger_cents;
    expect(await ledger()).toBe(80000);                 // days 1-8 billed; day 9 in its 24h window; day 10 broke
    const inc = await incidentId(c);
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await demoAdvance(c.db, a.id, 0, { autoFix: false, by: 3 });
    await demoFixDeployed(c.db, a.id);                   // end of day 12 -> billing restarts at day 13
    await demoAdvance(c.db, a.id, 30, { autoFix: false });
    for (let i = 0; i < 3; i++) await processOutbox(c.db, c.stripe);
    const days = (await c.db.query<any>('SELECT day_index,state FROM contract_days WHERE agreement_id=$1 ORDER BY day_index', [a.id])).rows;
    expect(days.filter((d: any) => d.state === 'EXCLUDED_CONFIRMED_DEFECT').map((d: any) => d.day_index)).toEqual([10, 11, 12]);
    const st = await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(st.ledger_cents).toBe(270000); expect(st.can_close).toBe(true);
    const r = await closeAndCharge(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(c.stripe.closed[0].total).toBe(270000);
    await deliver(c, evt(c, 'invoice.paid', { id: r.final_invoice_id, customer: a.cust, status: 'paid', amount_paid: 270000, billing_reason: 'subscription_cancel', lines: { data: [] } }));
    expect((await agr(a.id)).final_payment).toBe('PAID');
  });
  it('agency refuses to fix: incident stays open, days stay paused, Close stays locked', async () => {
    const a = await activeAgreement(c); await demoAdvance(c.db, a.id, 30, { autoFix: false });
    expect((await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id)).can_close).toBe(false);
  });
  it('UNKNOWN day (no telemetry): never billed automatically; both leads agree -> decided; 7-day escalation lets one reviewer decide', async () => {
    const a = await activeAgreement(c);
    const act = new Date((await agr(a.id)).activated_at).getTime();
    const at = new Date(act + 3 * 86400_000 + 3600_000);
    await c.db.query('UPDATE agreements SET sim_now=$2 WHERE id=$1', [a.id, at]); await runAccrual(c.db, a.id, at);
    const d1 = (await c.db.query<any>(`SELECT state,health FROM contract_days WHERE agreement_id=$1 AND day_index=1`, [a.id])).rows[0];
    expect(d1.health).toBe('UNKNOWN'); expect(d1.state).not.toMatch(/BILLABLE|METER/);
    await expect(voteUnknownDay(c.db, await P(c, IDS.ada), a.id, 1, true)).rejects.toThrow(/not a designated/);
    expect((await voteUnknownDay(c.db, await P(c, IDS.grace), a.id, 1, true)).status).toBe('PENDING');
    await expect(voteUnknownDay(c.db, await P(c, IDS.grace), a.id, 1, true)).rejects.toThrow(/already voted/);
    expect((await voteUnknownDay(c.db, await P(c, IDS.marcus), a.id, 1, true)).status).toBe('BILLABLE');
    // day 2: leads split, nothing happens until 7 days after the day ended
    await voteUnknownDay(c.db, await P(c, IDS.grace), a.id, 2, true);
    expect((await voteUnknownDay(c.db, await P(c, IDS.marcus), a.id, 2, false)).status).toBe('PENDING');
    // day 3: escalation after 7 days -> a single reviewer decides
    const late = new Date(act + 11 * 86400_000);
    await c.db.query('UPDATE agreements SET sim_now=$2 WHERE id=$1', [a.id, late]);
    expect((await voteUnknownDay(c.db, await P(c, IDS.marcus), a.id, 3, false)).status).toBe('EXCLUDED');
    expect((await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id)).can_close).toBe(false);
  });
});

describe('Close and charge: the planned subscription cancellation is not an alarm', () => {
  it('subscription.deleted after Close keeps payment status and raises no SUBSCRIPTION_CANCELLED notice', async () => {
    const a = await toEnd(true);
    await closeAndCharge(c.db, c.stripe, await P(c, IDS.ada), a.id);
    await deliver(c, evt(c, 'customer.subscription.deleted', { id: a.subId, customer: a.cust, status: 'canceled' }));
    const ag = await agr(a.id);
    expect(ag.payment_status).not.toBe('CANCELLED'); expect(ag.final_payment).toBe('CLOSING');
    expect((await c.db.query<any>(`SELECT count(*)::int n FROM notifications WHERE kind='SUBSCRIPTION_CANCELLED'`)).rows[0].n).toBe(0);
    expect((await c.db.query<any>(`SELECT count(*)::int n FROM audit_log WHERE action='SUBSCRIPTION_ENDED_BY_CLOSE'`)).rows[0].n).toBe(1);
  });
});
