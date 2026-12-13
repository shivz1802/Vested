import { describe, it, expect, beforeEach } from 'vitest';
import { ctx, Ctx, IDS, P, propose, authorize, activeAgreement, day, ledgerNet, incidentId, deliver, evt, DEMO_TERMS } from './helpers.js';
import { demoAdvance, demoDeploy } from '../src/services/demo.js';
import { submitReview } from '../src/services/reviews.js';
import { createAgreement } from '../src/services/agreements.js';
import { processOutbox, startCheckout, invoicePreview, reconcile, startPaymentRecovery } from '../src/services/billing.js';
import { handleWebhook } from '../src/services/webhooks.js';
import { runAccrual } from '../src/services/accrual.js';

let c: Ctx;
beforeEach(async () => { c = await ctx(); });
const status = async (id: string) => (await c.db.query<any>('SELECT status, payment_status FROM agreements WHERE id=$1', [id])).rows[0];
const auditCount = async (action: string) => (await c.db.query<any>('SELECT count(*)::int n FROM audit_log WHERE action=$1', [action])).rows[0].n as number;
const states = async (id: string) => (await day(c, id)).map((d: any) => d.state);

/** active agreement with days 1..N billable and sent to stripe */
async function sent(n = 5) {
  const a = await activeAgreement(c);
  await demoAdvance(c.db, a.id, n); await runAccrual(c.db, a.id, new Date(Date.now() + 10 * 86400_000 * 0)); 
  const ag = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [a.id])).rows[0];
  await runAccrual(c.db, a.id, new Date(new Date(ag.activated_at).getTime() + n * 86400_000 + 7 * 3600_000));
  await processOutbox(c.db, c.stripe);
  return a;
}
const invoice = (a: any, over: any = {}) => ({ id: 'in_1', customer: a.cust, subscription: a.subId, status: 'paid', amount_due: 0, amount_paid: 0, period_start: Math.floor(Date.now() / 1000) - 3600, period_end: Math.floor(Date.now() / 1000) + 3600, lines: { data: [] }, ...over });

describe('E. Stripe webhooks & checkout', () => {
  it('rejects a webhook with an invalid / missing signature, persisting nothing', async () => {
    const e = evt(c, 'invoice.paid', invoice({ cust: 'x' }));
    await expect(handleWebhook(c.db, c.stripe, Buffer.from(JSON.stringify(e)), 't=1,v1=deadbeef')).rejects.toThrow();
    await expect(handleWebhook(c.db, c.stripe, Buffer.from(JSON.stringify(e)), undefined)).rejects.toThrow();
    expect((await c.db.query<any>('SELECT count(*)::int n FROM stripe_webhook_events')).rows[0].n).toBe(0);
  });
  it('a tampered body fails signature verification (raw body is what is signed)', async () => {
    const e = evt(c, 'invoice.paid', invoice({ cust: 'x' })); const { payload, signature } = c.stripe.sign(e);
    await expect(handleWebhook(c.db, c.stripe, Buffer.from(payload.replace('paid', 'pAid')), signature)).rejects.toThrow();
  });
  it('successful redirect WITHOUT a webhook never activates anything', async () => {
    const id = await propose(c); await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id);
    await expect(demoDeploy(c.db, id)).rejects.toThrow(/payment authorization/);
    expect((await status(id)).payment_status).toBe('CHECKOUT_PENDING');
  });
  it('duplicate checkout webhook is idempotent', async () => {
    const id = await propose(c); const { session_id } = await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id);
    const cust = (await c.db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [id])).rows[0].id; c.stripe.addSubscription('sub_d', cust);
    const e = evt(c, 'checkout.session.completed', { id: session_id, mode: 'subscription', payment_status: 'no_payment_required', status: 'complete', subscription: 'sub_d', customer: cust });
    expect((await deliver(c, e)).status).toBe('processed'); expect((await deliver(c, e)).status).toBe('duplicate'); expect((await deliver(c, e)).status).toBe('duplicate');
    expect(await auditCount('PAYMENT_AUTHORIZED')).toBe(1);
    expect((await c.db.query<any>('SELECT count(*)::int n FROM stripe_webhook_events')).rows[0].n).toBe(1);
  });
  it('checkout completed but payment unpaid / no saved payment method => NOT authorized', async () => {
    const id = await propose(c); const { session_id } = await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id);
    const cust = (await c.db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [id])).rows[0].id;
    await deliver(c, evt(c, "checkout.session.completed", { id: session_id, mode: "subscription", payment_status: "unpaid", status: "complete", amount_total: 5000, subscription: "sub_u", customer: cust }));
    expect((await status(id)).payment_status).toBe('CHECKOUT_PENDING');
    c.stripe.addSubscription('sub_np', cust, { default_payment_method: null });
    await deliver(c, evt(c, 'checkout.session.completed', { id: session_id, mode: 'subscription', payment_status: 'no_payment_required', status: 'complete', subscription: 'sub_np', customer: cust }));
    expect((await status(id)).payment_status).toBe('REQUIRES_ATTENTION');
  });
  it('expired checkout session returns the agreement to NONE', async () => {
    const id = await propose(c); const { session_id } = await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id);
    await deliver(c, evt(c, 'checkout.session.expired', { id: session_id }));
    expect((await status(id)).payment_status).toBe('NONE');
  });
  it('failed webhook processing is recorded FAILED, surfaces an error (Stripe retries), and a retry succeeds', async () => {
    const id = await propose(c); const { session_id } = await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id);
    const cust = (await c.db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [id])).rows[0].id;
    const e = evt(c, 'checkout.session.completed', { id: session_id, mode: 'subscription', payment_status: 'no_payment_required', status: 'complete', subscription: 'sub_late', customer: cust });
    await expect(deliver(c, e)).rejects.toThrow();                     // subscription not retrievable yet (API error)
    expect((await c.db.query<any>('SELECT status FROM stripe_webhook_events WHERE event_id=$1', [e.id])).rows[0].status).toBe('FAILED');
    c.stripe.addSubscription('sub_late', cust);
    expect((await deliver(c, e)).status).toBe('processed');
    expect((await status(id)).payment_status).toBe('AUTHORIZED');
  });
  it('out-of-order subscription events: an older event never overwrites newer state', async () => {
    const a = await activeAgreement(c);
    await deliver(c, evt(c, 'customer.subscription.updated', { id: a.subId, customer: a.cust, status: 'active' }, 5_000_000_000));
    await deliver(c, evt(c, 'customer.subscription.created', { id: a.subId, customer: a.cust, status: 'incomplete' }, 4_000_000_000));
    expect((await c.db.query<any>('SELECT status FROM stripe_subscriptions WHERE id=$1', [a.subId])).rows[0].status).toBe('active');
  });
  it('subscription cancelled: usage is BLOCKED (not sent), earned amounts preserved, both parties notified', async () => {
    const a = await activeAgreement(c); await demoAdvance(c.db, a.id, 3);
    const ag = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [a.id])).rows[0];
    await runAccrual(c.db, a.id, new Date(new Date(ag.activated_at).getTime() + 3 * 86400_000 + 7 * 3600_000));
    await deliver(c, evt(c, 'customer.subscription.deleted', { id: a.subId, customer: a.cust, status: 'canceled' }));
    expect((await status(a.id)).payment_status).toBe('CANCELLED');
    await processOutbox(c.db, c.stripe);
    expect(c.stripe.meterEvents.size).toBe(0);
    expect(await ledgerNet(c, a.id)).toBe(30000);
    expect((await c.db.query<any>(`SELECT count(*)::int n FROM transactional_outbox WHERE status='BLOCKED'`)).rows[0].n).toBe(3);
    expect((await c.db.query<any>(`SELECT count(*)::int n FROM notifications WHERE kind='SUBSCRIPTION_CANCELLED'`)).rows[0].n).toBe(2);
  });
  it('payment failure: requires-attention, earned fees preserved, both notified, NEW agreements blocked, recovery restores', async () => {
    const a = await sent(3);
    const before = await ledgerNet(c, a.id);
    await deliver(c, evt(c, 'invoice.payment_failed', invoice(a, { status: 'open', amount_due: 30000 })));
    expect((await status(a.id)).payment_status).toBe('REQUIRES_ATTENTION');
    expect(await ledgerNet(c, a.id)).toBe(before);
    expect((await c.db.query<any>(`SELECT count(*)::int n FROM notifications WHERE kind='PAYMENT_FAILED'`)).rows[0].n).toBe(2);
    await expect(createAgreement(c.db, await P(c, IDS.ada), { ...DEMO_TERMS(), pr_ref: 'PR-NEW' })).rejects.toThrow(/payment authorization requires attention/);
    const rec = await startPaymentRecovery(c.db, c.stripe, await P(c, IDS.priya), a.id); expect(rec.url).toContain('checkout');
    await deliver(c, evt(c, 'invoice.paid', invoice(a, { status: 'paid', amount_paid: 30000 })));
    expect((await status(a.id)).payment_status).toBe('AUTHORIZED');
    expect((await c.db.query<any>(`SELECT payment_health FROM organizations WHERE id=$1`, [IDS.client])).rows[0].payment_health).toBe('OK');
  });
  it('invoice.paid event whose invoice is not actually paid is NOT treated as paid; a paid one marks days PAID; stale finalized cannot regress it', async () => {
    const a = await sent(3);
    const lines = { data: [{ amount: 30000, period: { start: Math.floor(Date.now() / 1000) - 3600, end: Math.floor(Date.now() / 1000) + 3600 } }] };
    await deliver(c, evt(c, 'invoice.paid', invoice(a, { status: 'open', lines }), 100));
    expect(await states(a.id)).not.toContain('PAID');
    await deliver(c, evt(c, 'invoice.paid', invoice(a, { id: 'in_2', status: 'paid', amount_paid: 30000, lines }), 300));
    expect((await states(a.id)).filter((s: string) => s === 'PAID').length).toBe(3);
    await deliver(c, evt(c, 'invoice.finalized', invoice(a, { id: 'in_2', status: 'open', lines }), 200));
    const inv = (await c.db.query<any>(`SELECT * FROM stripe_invoices WHERE id='in_2'`)).rows[0];
    expect(inv.status).toBe('paid'); expect(inv.ledger_total_cents).toBe(30000); expect(inv.reconciled).toBe(true);
  });
  it('invoice whose lines differ from the ledger is flagged unreconciled', async () => {
    const a = await sent(3);
    const lines = { data: [{ amount: 29999, period: { start: Math.floor(Date.now() / 1000) - 3600, end: Math.floor(Date.now() / 1000) + 3600 } }] };
    await deliver(c, evt(c, 'invoice.finalized', invoice(a, { status: 'open', lines })));
    expect((await c.db.query<any>(`SELECT reconciled FROM stripe_invoices WHERE id='in_1'`)).rows[0].reconciled).toBe(false);
  });
});

describe('E. meter-event delivery (outbox)', () => {
  async function billable(n = 2) {
    const a = await activeAgreement(c); await demoAdvance(c.db, a.id, n);
    const ag = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [a.id])).rows[0];
    await runAccrual(c.db, a.id, new Date(new Date(ag.activated_at).getTime() + n * 86400_000 + 7 * 3600_000)); return a;
  }
  it('timeout => retried with backoff, exactly one meter event, one DB row', async () => {
    const a = await billable(1); c.stripe.failNext = ['timeout'];
    expect((await processOutbox(c.db, c.stripe)).retried).toBe(1);
    expect((await processOutbox(c.db, c.stripe)).sent).toBe(0);                          // not due yet (backoff)
    expect((await processOutbox(c.db, c.stripe, new Date(Date.now() + 3600_000))).sent).toBe(1);
    expect(c.stripe.meterEvents.size).toBe(1);
    expect((await c.db.query<any>('SELECT count(*)::int n FROM stripe_meter_events')).rows[0].n).toBe(1);
    expect((await states(a.id))[0]).toBe('METER_SUBMITTED');
  });
  it('Stripe accepts the event but the app "crashes" before saving the response => retry does not double count', async () => {
    const a = await billable(1); c.stripe.failNext = ['crash_after_accept'];
    await processOutbox(c.db, c.stripe); await processOutbox(c.db, c.stripe, new Date(Date.now() + 3600_000));
    expect(c.stripe.meterEvents.size).toBe(1); expect(await c.stripe.meterEventTotal(a.cust)).toBe(10000);
  });
  it('process death mid-send (stuck SENDING lease) is recovered by a later worker', async () => {
    await billable(1);
    await c.db.query(`UPDATE transactional_outbox SET status='SENDING', lease_until=now()-interval '1 minute'`);
    expect((await processOutbox(c.db, c.stripe)).sent).toBe(1);
  });
  it('rejected event is parked as REJECTED (needs attention); earned amount stays in the ledger', async () => {
    const a = await billable(1); c.stripe.failNext = ['reject'];
    expect((await processOutbox(c.db, c.stripe)).rejected).toBe(1);
    expect((await states(a.id))[0]).toBe('BILLABLE'); expect(await ledgerNet(c, a.id)).toBe(10000);
    expect((await reconcile(c.db, c.stripe, a.id)).unsent_cents).toBe(10000);
  });
  it('a meter event "submitted twice" (outbox row duplicated / re-run) is blocked by the permanent DB unique identifier', async () => {
    const a = await billable(1); await processOutbox(c.db, c.stripe);
    const ob = (await c.db.query<any>('SELECT * FROM transactional_outbox')).rows[0];
    await expect(c.db.query(`INSERT INTO transactional_outbox(id,kind,ledger_id,agreement_id,payload) VALUES ('dup','METER_EVENT',$1,$2,'{}')`, [ob.ledger_id, a.id])).rejects.toThrow();
    await expect(c.db.query(`INSERT INTO stripe_meter_events(id,identifier,outbox_id,ledger_id,agreement_id,stripe_customer_id,value_cents,stripe_timestamp,status) VALUES ('z',$1,'zz','zz',$2,'c',1,now(),'SUBMITTED')`, [ob.payload.identifier, a.id])).rejects.toThrow();
  });
  it('usage identifiers are stable (derived from the accrual), never random', async () => {
    const a = await billable(2); const d = await day(c, a.id);
    const ids = (await c.db.query<any>(`SELECT payload->>'identifier' i FROM transactional_outbox ORDER BY created_at`)).rows.map((r: any) => r.i);
    expect(ids).toEqual([`vested_${a.id}_1`, `vested_${a.id}_2`]);
  });
  it('value sent to Stripe equals the daily fee in cents (unit price $0.01)', async () => {
    const a = await billable(1); await processOutbox(c.db, c.stripe);
    expect([...c.stripe.meterEvents.values()][0].value).toBe(10000);
    expect((await c.db.query<any>('SELECT value_cents FROM stripe_meter_events')).rows[0].value_cents).toBe(10000);
  });
  it('invoice preview is labelled a preview; stale usage is flagged; ledger stays the source of truth', async () => {
    const a = await billable(2); await processOutbox(c.db, c.stripe);
    const ok = await invoicePreview(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(ok.label).toMatch(/not a charge/i); expect(ok.in_sync).toBe(true); expect(ok.stripe_preview_total_cents).toBe(20000);
    c.stripe.previewStaleCents = 10000;
    const stale = await invoicePreview(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(stale.in_sync).toBe(false); expect(stale.caveat).toMatch(/stale/i);
    expect((await reconcile(c.db, c.stripe, a.id)).ledger_matches_submitted).toBe(true);
  });
  it('meter adjustment: cancelled when Stripe permits; BLOCKED with credit-note guidance when it does not', async () => {
    for (const allowed of [true, false]) {
      c = await ctx(); const a = await activeAgreement(c); await demoAdvance(c.db, a.id, 13);
      const ag = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [a.id])).rows[0];
      const inc = await incidentId(c);
      for (const [i, who] of [IDS.grace, IDS.marcus].entries()) { void i; await submitReview(c.db, await P(c, who), { incidentId: inc, agreementId: a.id, outcome: 'NOT_COVERED' }); }
      await runAccrual(c.db, a.id, new Date(new Date(ag.activated_at).getTime() + 13 * 86400_000 + 7 * 3600_000)); await processOutbox(c.db, c.stripe);
      // pretend a later dispute: day 10 already METER_SUBMITTED gets credited
      const d10 = (await day(c, a.id))[9]; expect(d10.state).toBe('METER_SUBMITTED');
      const led = (await c.db.query<any>(`SELECT * FROM billing_ledger WHERE contract_day_id=$1 AND entry_type='ACCRUAL'`, [d10.id])).rows[0];
      await c.db.query(`UPDATE contract_days SET state='CREDITED' WHERE id=$1`, [d10.id]);
      await c.db.query(`INSERT INTO billing_ledger(id,agreement_id,contract_day_id,entry_type,generation,amount_cents,idempotency_key,earned_for_day) VALUES ('cr1',$1,$2,'CREDIT',1,$3,'credit-k',now())`, [a.id, d10.id, led.amount_cents]);
      // Inserted as already-due: the DB's now() and the app's clock are different machines on a real server and can differ by a few ms, which would make a just-inserted row look 'not yet due'.
      await c.db.query(`INSERT INTO transactional_outbox(id,kind,ledger_id,agreement_id,payload,next_attempt_at) VALUES ('ob_adj','METER_ADJUSTMENT','cr1',$1,$2, now() - interval '1 minute')`, [a.id, JSON.stringify({ original_ledger_id: led.id, amount_cents: led.amount_cents })]);
      c.stripe.adjustmentsAllowed = allowed; await processOutbox(c.db, c.stripe);
      const ob = (await c.db.query<any>(`SELECT status,last_error FROM transactional_outbox WHERE id='ob_adj'`)).rows[0];
      if (allowed) { expect(ob.status).toBe('SENT'); expect(await c.stripe.meterEventTotal(a.cust)).toBe(130000 - 10000); }
      else { expect(ob.status).toBe('BLOCKED'); expect(ob.last_error).toMatch(/credit note/); }
    }
  });
  it('credit-note workflow for an already-invoiced day', async () => {
    const a = await sent(2);
    await deliver(c, evt(c, 'invoice.finalized', invoice(a, { status: 'open' })));
    const d = (await day(c, a.id))[0]; const led = (await c.db.query<any>(`SELECT * FROM billing_ledger WHERE contract_day_id=$1`, [d.id])).rows[0];
    await c.db.query(`INSERT INTO billing_ledger(id,agreement_id,contract_day_id,entry_type,generation,amount_cents,idempotency_key,earned_for_day) VALUES ('cr2',$1,$2,'CREDIT',1,$3,'ck2',now())`, [a.id, d.id, led.amount_cents]);
    await c.db.query(`INSERT INTO transactional_outbox(id,kind,ledger_id,agreement_id,payload,next_attempt_at) VALUES ('ob_cn','CREDIT_NOTE','cr2',$1,$2, now() - interval '1 minute')`, [a.id, JSON.stringify({ amount_cents: led.amount_cents })]);
    await processOutbox(c.db, c.stripe);
    expect(c.stripe.creditNotes).toHaveLength(1); expect(c.stripe.creditNotes[0]).toMatchObject({ invoiceId: 'in_1', amountCents: 10000 });
  });
});
