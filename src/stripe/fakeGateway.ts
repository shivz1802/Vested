import Stripe from 'stripe';
import crypto from 'node:crypto';
import { StripeApiError, type StripeEvent, type StripeGateway } from './gateway.js';
import type { Currency } from '../domain/pricing.js';

/** In-memory Stripe stand-in for automated tests. Webhook signature verification uses the REAL Stripe SDK code path. */
export class FakeStripe implements StripeGateway {
  secret = 'whsec' + '_testsecret_0123456789';
  private lib = new Stripe('sk_test_fake');
  meterEvents = new Map<string, { identifier: string; customerId: string; value: number; timestamp: number; cancelled: boolean }>();
  customers = new Map<string, any>();
  subs = new Map<string, any>();
  creditNotes: any[] = [];
  /** failure injection: next N sendMeterEvent calls behave as given */
  failNext: ('timeout' | 'reject' | 'crash_after_accept')[] = [];
  adjustmentsAllowed = true;
  previewStaleCents: number | null = null;
  clockCalls: number[] = [];
  private n = 0;
  private id = (p: string) => `${p}_${++this.n}${crypto.randomBytes(3).toString('hex')}`;

  /** Same shape as the real catalog: one meter, one metered price per currency. */
  static PRICES: Record<Currency, string> = { USD: 'price_fake_usd', EUR: 'price_fake_eur', GBP: 'price_fake_gbp' };
  checkouts: { customerId: string; priceId: string; currency: Currency; consentText?: string }[] = [];
  setups: { customerId: string; currency: Currency }[] = [];
  private customerCurrency = new Map<string, Currency>();
  async ensureCatalog() { return { meterId: 'mtr_fake', priceId: FakeStripe.PRICES.USD, prices: { ...FakeStripe.PRICES } }; }
  async createCustomer(a: any) { const id = this.id('cus'); this.customers.set(id, a); return { id, testClockId: a.testClock ? this.id('clock') : undefined }; }
  async createCheckoutSession(a: any) {
    const currency = (Object.keys(FakeStripe.PRICES) as Currency[]).find((c) => FakeStripe.PRICES[c] === a.priceId);
    if (!currency) throw new StripeApiError(`No such price: '${a.priceId}'`, 'resource_missing');
    const prev = this.customerCurrency.get(a.customerId);
    if (prev && prev !== currency) throw new StripeApiError(`You cannot combine currencies on a single customer. This customer has had a subscription or payment in ${prev.toLowerCase()}, but you are trying to pay in ${currency.toLowerCase()}.`, 'invalid_request_error');
    this.customerCurrency.set(a.customerId, currency); this.checkouts.push({ customerId: a.customerId, priceId: a.priceId, currency, consentText: a.consentText });
    const id = this.id('cs_test'); return { id, url: `https://checkout.stripe.test/${id}` };
  }
  async createSetupSession(a: any) { this.setups.push({ customerId: a.customerId, currency: a.currency }); const id = this.id('cs_test'); return { id, url: `https://checkout.stripe.test/${id}` }; }
  currencyOf(customerId: string): Currency { return this.customerCurrency.get(customerId) ?? 'USD'; }
  async retrieveSubscription(id: string) { const s = this.subs.get(id); if (!s) throw new StripeApiError('no such subscription', 'resource_missing'); return { currency: this.currencyOf(s.customer), ...s }; }
  addSubscription(id: string, customer: string, opts: Partial<{ status: string; default_payment_method: string | null }> = {}) {
    this.subs.set(id, { id, customer, status: 'active', default_payment_method: 'pm_card_visa', current_period_start: 1_700_000_000, current_period_end: 1_702_592_000, ...opts });
  }
  async sendMeterEvent(a: { identifier: string; customerId: string; valueCents: number; timestamp: number }) {
    const mode = this.failNext.shift();
    if (mode === 'timeout') throw new StripeApiError('request timed out', 'timeout', true);
    if (mode === 'reject') throw new StripeApiError('invalid customer mapping', 'invalid_request_error', false);
    const dup = this.meterEvents.get(a.identifier);
    if (dup && (dup.timestamp !== a.timestamp || dup.value !== a.valueCents)) throw new StripeApiError('Keys for idempotent requests can only be used with the same parameters', 'idempotency_error');
    if (!dup) this.meterEvents.set(a.identifier, { identifier: a.identifier, customerId: a.customerId, value: a.valueCents, timestamp: a.timestamp, cancelled: false });
    if (mode === 'crash_after_accept') throw new StripeApiError('connection reset after accept', 'connection', true);
    return { identifier: a.identifier, created: Math.floor(Date.now() / 1000) };
  }
  async adjustMeterEvent(identifier: string) {
    if (!this.adjustmentsAllowed) throw new StripeApiError('event too old to cancel', 'meter_event_adjustment_not_permitted');
    const e = this.meterEvents.get(identifier); if (e) e.cancelled = true;
  }
  async meterEventTotal(customerId: string) { return [...this.meterEvents.values()].filter((e) => e.customerId === customerId && !e.cancelled).reduce((t, e) => t + e.value, 0); }
  async previewInvoice(a: { customerId: string }) {
    const total = this.previewStaleCents ?? (await this.meterEventTotal(a.customerId));
    return { total, currency: this.currencyOf(a.customerId), lines: [{ description: 'Vested earned fees', amount: total }], period_end: 1_702_592_000 };
  }
  async createCreditNote(a: any) { this.creditNotes.push(a); return { id: this.id('cn') }; }
  appliedSetups: string[] = [];
  async applySetupSession(sessionId: string) { this.appliedSetups.push(sessionId); }
  closed: any[] = []; closeStatus: 'paid' | 'open' = 'paid';
  async closeAndCharge(a: { subscriptionId: string; customerId: string }) {
    const total = await this.meterEventTotal(a.customerId); const invoiceId = this.id('in');
    this.closed.push({ ...a, invoiceId, total });
    return { invoiceId, status: this.closeStatus, amountPaid: this.closeStatus === 'paid' ? total : 0 };
  }
  async customerClockTime(_c: string): Promise<number | null> { return null; }
  async advanceTestClock(_id: string, t: number) { this.clockCalls.push(t); }

  constructEvent(raw: Buffer, signature: string | undefined): StripeEvent {
    if (!signature) throw new Error('missing signature');
    return this.lib.webhooks.constructEvent(raw, signature, this.secret) as unknown as StripeEvent;
  }
  /** Build a correctly signed webhook delivery for an event object. */
  sign(event: StripeEvent) {
    const payload = JSON.stringify(event);
    return { payload, signature: this.lib.webhooks.generateTestHeaderString({ payload, secret: this.secret }) };
  }
}
