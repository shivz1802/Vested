import { describe, it, expect, beforeEach } from 'vitest';
import { ctx, Ctx, IDS, P, propose, authorize, activeAgreement, incidentId, deliver, evt, DEMO_TERMS } from './helpers.js';
import { fmtMoney, fmtUsd } from '../src/domain/pricing.js';
import { TermsInput, buildTerms } from '../src/domain/terms.js';
import { FakeStripe } from '../src/stripe/fakeGateway.js';
import { amendAgreement, acceptAgreement } from '../src/services/agreements.js';
import { startCheckout, invoicePreview, processOutbox, reconcile } from '../src/services/billing.js';
import { closeStatus } from '../src/services/close.js';
import { demoAdvance } from '../src/services/demo.js';
import { submitReview } from '../src/services/reviews.js';
import { runAccrual } from '../src/services/accrual.js';

let c: Ctx;
beforeEach(async () => { c = await ctx(); });
const pay = async (id: string) => (await c.db.query<any>('SELECT payment_status, final_payment FROM agreements WHERE id=$1', [id])).rows[0];
const audits = async (action: string) => (await c.db.query<any>('SELECT count(*)::int n FROM audit_log WHERE action=$1', [action])).rows[0].n as number;

describe('M. multi-currency (USD / EUR / GBP)', () => {
  it('formats minor units with the right symbol; fmtUsd is unchanged', () => {
    expect(fmtMoney(270000, 'EUR')).toBe('€2,700.00');
    expect(fmtMoney(10000, 'GBP')).toBe('£100.00');
    expect(fmtMoney(-5, 'USD')).toBe('-$0.05');
    expect(fmtUsd(300000)).toBe('$3,000.00');
  });

  it('terms default to USD, accept EUR/GBP, and reject anything else (e.g. zero-decimal JPY)', () => {
    const { currency: _drop, ...noCur } = DEMO_TERMS() as any;
    expect(buildTerms(TermsInput.parse(noCur)).currency).toBe('USD');
    expect(buildTerms(TermsInput.parse({ ...DEMO_TERMS(), currency: 'EUR' })).currency).toBe('EUR');
    expect(TermsInput.safeParse({ ...DEMO_TERMS(), currency: 'JPY' }).success).toBe(false);
    expect(TermsInput.safeParse({ ...DEMO_TERMS(), currency: 'eur' }).success).toBe(false);
  });

  it('the allocation is currency-neutral: 30 days of a £3,000 cap sum exactly to 300000 pence', () => {
    const t = buildTerms(TermsInput.parse({ ...DEMO_TERMS(), currency: 'GBP' }));
    expect(t.daily_allocation_cents.reduce((a, b) => a + b, 0)).toBe(300000);
  });

  for (const cur of ['EUR', 'GBP'] as const) {
    it(`${cur}: checkout uses the ${cur} price, consent text shows the ${cur} amount, webhook authorizes`, async () => {
      const id = await propose(c, { currency: cur });
      const r = await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id);
      expect(c.stripe.checkouts.at(-1)).toMatchObject({ priceId: FakeStripe.PRICES[cur], currency: cur });
      expect(c.stripe.checkouts.at(-1)!.consentText).toContain(`maximum of ${fmtMoney(300000, cur)} (${cur})`);
      expect(c.stripe.checkouts.at(-1)!.consentText).not.toContain('$');
      const cust = (await c.db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [id])).rows[0].id;
      c.stripe.addSubscription('sub_' + cur, cust);
      await deliver(c, evt(c, 'checkout.session.completed', { id: r.session_id, mode: 'subscription', payment_status: 'unpaid', status: 'complete', amount_total: 0, subscription: 'sub_' + cur, customer: cust }));
      expect((await pay(id)).payment_status).toBe('AUTHORIZED');
    });
  }

  it('meter values are minor units of the agreed currency; reconcile and preview report that currency', async () => {
    const a = await activeAgreement(c, { currency: 'EUR' });
    await demoAdvance(c.db, a.id, 2);
    const ag = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [a.id])).rows[0];
    await runAccrual(c.db, a.id, new Date(new Date(ag.activated_at).getTime() + 2 * 86400_000 + 7 * 3600_000));
    await processOutbox(c.db, c.stripe);
    expect([...c.stripe.meterEvents.values()].every((e: any) => e.value === 10000)).toBe(true);
    expect((await reconcile(c.db, c.stripe, a.id)).currency).toBe('EUR');
    const pv = await invoicePreview(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(pv.currency).toBe('EUR'); expect(pv.stripe_currency).toBe('EUR'); expect(pv.in_sync).toBe(true);
  });

  it('fails closed: a subscription in a different currency does NOT authorize payment', async () => {
    const id = await propose(c, { currency: 'GBP' });
    const { session_id } = await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id);
    const cust = (await c.db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [id])).rows[0].id;
    c.stripe.addSubscription('sub_x', cust);
    c.stripe.currencyOf = () => 'USD'; // Stripe says the subscription bills in USD
    await deliver(c, evt(c, 'checkout.session.completed', { id: session_id, mode: 'subscription', payment_status: 'unpaid', status: 'complete', amount_total: 0, subscription: 'sub_x', customer: cust }));
    expect((await pay(id)).payment_status).toBe('REQUIRES_ATTENTION');
    expect(await audits('PAYMENT_CURRENCY_MISMATCH')).toBe(1);
    expect(await audits('PAYMENT_AUTHORIZED')).toBe(0);
  });

  it('a Stripe customer can never be given a second currency (the fake mirrors Stripe)', async () => {
    await c.stripe.createCheckoutSession({ customerId: 'cus_1', priceId: FakeStripe.PRICES.EUR } as any);
    await expect(c.stripe.createCheckoutSession({ customerId: 'cus_1', priceId: FakeStripe.PRICES.USD } as any)).rejects.toThrow(/combine currencies/);
  });

  it('currency is frozen once payment authorization starts and while ACTIVE; editable before', async () => {
    const id = await propose(c, { currency: 'EUR' }, false);
    expect((await amendAgreement(c.db, await P(c, IDS.ada), id, { ...DEMO_TERMS(), currency: 'GBP' })).version).toBe(2);
    const id2 = await propose(c, { currency: 'EUR', pr_ref: 'PR-2' });
    await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id2);
    await expect(amendAgreement(c.db, await P(c, IDS.ada), id2, { ...DEMO_TERMS(), pr_ref: 'PR-2', currency: 'USD' })).rejects.toThrow(/currency cannot change/);
    const a = await activeAgreement(c, { currency: 'GBP', pr_ref: 'PR-3' });
    await expect(amendAgreement(c.db, await P(c, IDS.ada), a.id, { ...DEMO_TERMS(), pr_ref: 'PR-3', currency: 'EUR' })).rejects.toThrow(/currency/);
  });

  it('an invoice in another currency is never reconciled and never marks anything PAID', async () => {
    const a = await activeAgreement(c, { currency: 'EUR' });
    const now = Math.floor(Date.now() / 1000);
    await deliver(c, evt(c, 'invoice.paid', { id: 'in_usd', customer: a.cust, subscription: a.subId, status: 'paid', currency: 'usd', amount_due: 100, amount_paid: 100, billing_reason: 'subscription_cancel', period_start: now - 3600, period_end: now + 3600, lines: { data: [{ amount: 0 }] } }));
    const inv = (await c.db.query<any>(`SELECT reconciled, currency FROM stripe_invoices WHERE id='in_usd'`)).rows[0];
    expect(inv.currency).toBe('USD'); expect(inv.reconciled).toBe(false);
    expect(await audits('INVOICE_CURRENCY_MISMATCH')).toBe(1);
    expect((await pay(a.id)).final_payment).not.toBe('PAID');
    await deliver(c, evt(c, 'invoice.finalized', { id: 'in_eur', customer: a.cust, subscription: a.subId, status: 'open', currency: 'eur', period_start: now - 3600, period_end: now + 3600, lines: { data: [{ amount: 0 }] } }));
    expect((await c.db.query<any>(`SELECT reconciled FROM stripe_invoices WHERE id='in_eur'`)).rows[0].reconciled).toBe(true);
  });

  it('preview and close are blocked when Stripe bills in a different currency', async () => {
    const a = await activeAgreement(c, { currency: 'EUR' });
    await demoAdvance(c.db, a.id, 13);
    const inc = await incidentId(c);
    for (const u of [IDS.grace, IDS.marcus]) await submitReview(c.db, await P(c, u), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await demoAdvance(c.db, a.id, 30); await processOutbox(c.db, c.stripe); await processOutbox(c.db, c.stripe);
    expect((await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id)).can_close).toBe(true);
    c.stripe.currencyOf = () => 'GBP';
    const pv = await invoicePreview(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(pv.in_sync).toBe(false); expect(pv.caveat).toMatch(/GBP.*EUR/);
    const st = await closeStatus(c.db, c.stripe, await P(c, IDS.ada), a.id);
    expect(st.can_close).toBe(false); expect(st.reasons.join()).toMatch(/bills in GBP but the agreement is in EUR/);
  });

  it('legacy terms without a currency field read as USD and can still be amended while ACTIVE', async () => {
    const a = await activeAgreement(c);
    // Versions are append-only, so simulate a pre-multi-currency version by appending one without the field and accepting it.
    const v1 = (await c.db.query<any>(`SELECT terms, terms_hash FROM agreement_versions WHERE agreement_id=$1 AND version=1`, [a.id])).rows[0];
    const { currency: _c, ...legacy } = v1.terms;
    await c.db.query(`INSERT INTO agreement_versions(id,agreement_id,version,terms,terms_hash,created_by) VALUES ('av_legacy',$1,2,$2,$3,$4)`, [a.id, JSON.stringify(legacy), v1.terms_hash + '0', IDS.ada]);
    await acceptAgreement(c.db, await P(c, IDS.ada), a.id, 2); await acceptAgreement(c.db, await P(c, IDS.priya), a.id, 2);
    expect((await c.db.query<any>(`SELECT terms FROM agreement_versions WHERE id='av_legacy'`)).rows[0].terms.currency).toBeUndefined();
    expect((await reconcile(c.db, c.stripe, a.id)).currency).toBe('USD');
    await expect(amendAgreement(c.db, await P(c, IDS.ada), a.id, { ...DEMO_TERMS(), exclusions: ['x'] })).resolves.toBeTruthy();
  });
});

describe('checkout re-click', () => {
  it('clicking Authorize twice (Stripe returns the same idempotent session) does not fail', async () => {
    const id = await propose(c);
    const orig = c.stripe.createCheckoutSession.bind(c.stripe); const first = await orig({ customerId: 'x', priceId: FakeStripe.PRICES.USD } as any);
    c.stripe.createCheckoutSession = async () => first; // same session id returned both times
    await startCheckout(c.db, c.stripe, await P(c, IDS.priya), id);
    await expect(startCheckout(c.db, c.stripe, await P(c, IDS.priya), id)).resolves.toMatchObject({ session_id: first.id });
    expect((await c.db.query<any>('SELECT count(*)::int n FROM checkout_sessions WHERE id=$1', [first.id])).rows[0].n).toBe(1);
  });
});
