import Stripe from 'stripe';
import { config } from '../config.js';
import { StripeApiError, type StripeEvent, type StripeGateway } from './gateway.js';
import { CURRENCIES, type Currency } from '../domain/pricing.js';
import type { Queryable } from '../db/db.js';

const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
  try { return await fn(); } catch (e: any) {
    const transient = e?.type === 'StripeConnectionError' || e?.type === 'StripeAPIError' || e?.type === 'StripeRateLimitError' || e?.statusCode >= 500;
    throw new StripeApiError(e?.message ?? String(e), e?.code, transient);
  }
};

/** Stripe Billing Meters integration against the assigned SANDBOX merchant account (agency = merchant of record; no Connect, no transfers). */
export class RealStripe implements StripeGateway {
  private s: Stripe;
  constructor(private db: Queryable, key = config.stripeSecretKey, private webhookSecret = config.stripeWebhookSecret) { this.s = new Stripe(key, { maxNetworkRetries: 2, timeout: 20_000, appInfo: { name: 'vested-mvp' } }); }

  private async setting(k: string) { return (await this.db.query<any>('SELECT value FROM app_settings WHERE key=$1', [k])).rows[0]?.value as string | undefined; }
  private async save(k: string, v: string) { await this.db.query('INSERT INTO app_settings(key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, v]); }

  private verifiedPrices = new Map<string, string>(); // priceId -> currency, checked once per process

  /**
   * Idempotently provisions one meter (sum of minor units) + one metered price per currency (1 minor unit each, same meter).
   * USD keeps its original pin (STRIPE_PRICE_ID / setting stripe_price_id). EUR/GBP: STRIPE_PRICE_ID_EUR|GBP, else the DB setting,
   * else the Stripe lookup_key vested_earned_<cur>, else created. Every price is verified against Stripe: right currency, right meter.
   */
  async ensureCatalog() {
    const meterId = await this.ensureMeter();
    const prices = {} as Record<Currency, string>;
    for (const cur of CURRENCIES) prices[cur] = await this.ensurePrice(cur, meterId);
    return { meterId, priceId: prices.USD, prices };
  }

  private async ensurePrice(cur: Currency, meterId: string): Promise<string> {
    const lc = cur.toLowerCase(), envKey = cur === 'USD' ? 'STRIPE_PRICE_ID' : `STRIPE_PRICE_ID_${cur}`, settingKey = cur === 'USD' ? 'stripe_price_id' : `stripe_price_id_${lc}`;
    let priceId = process.env[envKey] || (await this.setting(settingKey));
    if (!priceId) {
      const lookup = `vested_earned_${lc}`;
      priceId = (await wrap(() => this.s.prices.list({ lookup_keys: [lookup], active: true, limit: 1 }))).data[0]?.id;
      if (!priceId) {
        const product = await this.productId();
        priceId = (await wrap(() => this.s.prices.create({ product, currency: lc, unit_amount: 1, billing_scheme: 'per_unit', lookup_key: lookup, nickname: `Vested earned fee (${cur}, 1 minor unit)`, recurring: { interval: 'month', usage_type: 'metered', meter: meterId } }, { idempotencyKey: `vested-price-${lc}-${meterId}` }))).id;
      }
      await this.save(settingKey, priceId);
    }
    if (this.verifiedPrices.get(priceId) !== cur) {
      const p: any = await wrap(() => this.s.prices.retrieve(priceId!));
      if (p.currency !== lc) throw new StripeApiError(`Stripe price ${priceId} is in ${String(p.currency).toUpperCase()}, expected ${cur} (check ${envKey})`);
      if (p.recurring?.meter && p.recurring.meter !== meterId) throw new StripeApiError(`Stripe price ${priceId} is attached to meter ${p.recurring.meter}, expected ${meterId}`);
      if (p.unit_amount !== 1) throw new StripeApiError(`Stripe price ${priceId} must cost 1 minor unit per meter unit, found ${p.unit_amount}`);
      this.verifiedPrices.set(priceId, cur);
    }
    return priceId;
  }

  /** The product all Vested prices hang off: reuse the USD price's product when one exists. */
  private async productId(): Promise<string> {
    const usd = process.env.STRIPE_PRICE_ID || (await this.setting('stripe_price_id'))
      || (await wrap(() => this.s.prices.list({ lookup_keys: ['vested_earned_usd'], active: true, limit: 1 }))).data[0]?.id;
    if (usd) { const p: any = await wrap(() => this.s.prices.retrieve(usd)); return typeof p.product === 'string' ? p.product : p.product.id; }
    return (await wrap(() => this.s.products.create({ name: 'Vested reliability-earned fee', description: 'Earned fees for production changes, metered in minor currency units (1 unit = 1 cent / penny)' }, { idempotencyKey: 'vested-product-v2' }))).id;
  }

  private async ensureMeter(): Promise<string> {
    let meterId = process.env.STRIPE_METER_ID || (await this.setting('stripe_meter_id'));
    if (!meterId) {
      const existing = await wrap(() => this.s.billing.meters.list({ status: 'active', limit: 100 }));
      meterId = existing.data.find((m) => m.event_name === config.meterEventName)?.id;
      if (!meterId) meterId = (await wrap(() => this.s.billing.meters.create({ display_name: 'Vested earned reliability fees (cents)', event_name: config.meterEventName, default_aggregation: { formula: 'sum' }, customer_mapping: { event_payload_key: 'stripe_customer_id', type: 'by_id' }, value_settings: { event_payload_key: 'value' } }, { idempotencyKey: 'vested-meter-v1' }))).id;
      await this.save('stripe_meter_id', meterId);
    }
    return meterId;
  }

  async createCustomer(a: { name: string; email: string; agreementId: string; testClock?: boolean }) {
    let testClockId: string | undefined;
    if (a.testClock) testClockId = (await wrap(() => this.s.testHelpers.testClocks.create({ frozen_time: Math.floor(Date.now() / 1000), name: `vested-${a.agreementId}` }))).id;
    const c = await wrap(() => this.s.customers.create({ name: a.name, email: a.email, metadata: { vested_agreement_id: a.agreementId }, ...(testClockId ? { test_clock: testClockId } : {}) }, { idempotencyKey: `vested-cust-${a.agreementId}` }));
    return { id: c.id, testClockId };
  }

  async createCheckoutSession(a: Parameters<StripeGateway['createCheckoutSession']>[0]) {
    const s = await wrap(() => this.s.checkout.sessions.create({
      mode: 'subscription', customer: a.customerId, line_items: [{ price: a.priceId }],
      payment_method_collection: 'always',
      custom_text: { submit: { message: a.consentText } },
      success_url: a.successUrl, cancel_url: a.cancelUrl,
      client_reference_id: a.agreementId,
      metadata: { vested_agreement_id: a.agreementId, vested_version: String(a.version) },
      subscription_data: { metadata: { vested_agreement_id: a.agreementId } },
    }, { idempotencyKey: `vested-cs-${a.agreementId}-${a.version}-${Math.floor(Date.now() / 600_000)}` }));
    return { id: s.id, url: s.url! };
  }

  async createSetupSession(a: Parameters<StripeGateway['createSetupSession']>[0]) {
    const s = await wrap(() => this.s.checkout.sessions.create({ mode: 'setup', customer: a.customerId, currency: a.currency.toLowerCase(), success_url: a.successUrl, cancel_url: a.cancelUrl, metadata: { vested_agreement_id: a.agreementId, vested_subscription_id: a.subscriptionId, vested_purpose: 'payment_method_recovery' } }));
    return { id: s.id, url: s.url! };
  }

  async retrieveSubscription(id: string) {
    const x: any = await wrap(() => this.s.subscriptions.retrieve(id, { expand: ['default_payment_method'] }));
    const item = x.items?.data?.[0];
    return { id: x.id, status: x.status, customer: typeof x.customer === 'string' ? x.customer : x.customer.id, currency: String(x.currency ?? item?.price?.currency ?? '').toUpperCase(), default_payment_method: typeof x.default_payment_method === 'string' ? x.default_payment_method : x.default_payment_method?.id ?? null, current_period_start: item?.current_period_start ?? x.current_period_start, current_period_end: item?.current_period_end ?? x.current_period_end };
  }

  async sendMeterEvent(a: { identifier: string; customerId: string; valueCents: number; timestamp: number }) {
    const e = await wrap(() => this.s.billing.meterEvents.create({ event_name: config.meterEventName, identifier: a.identifier, timestamp: a.timestamp, payload: { stripe_customer_id: a.customerId, value: String(a.valueCents) } }, { idempotencyKey: a.identifier }));
    return { identifier: e.identifier, created: e.created };
  }
  async adjustMeterEvent(identifier: string) {
    await wrap(() => this.s.billing.meterEventAdjustments.create({ event_name: config.meterEventName, type: 'cancel', cancel: { identifier } }, { idempotencyKey: `cancel-${identifier}` }));
  }
  async meterEventTotal(customerId: string, from: number, to: number) {
    const { meterId } = await this.ensureCatalog();
    const D = 86400; from = Math.floor(from / D) * D; to = Math.ceil(to / D) * D; // Stripe requires day-aligned bounds for daily grouping
    const sums = await wrap(() => this.s.billing.meters.listEventSummaries(meterId, { customer: customerId, start_time: from, end_time: to, value_grouping_window: 'day' }));
    return sums.data.reduce((t, x) => t + x.aggregated_value, 0);
  }
  async previewInvoice(a: { customerId: string; subscriptionId: string }) {
    const p: any = await wrap(() => this.s.invoices.createPreview({ customer: a.customerId, subscription: a.subscriptionId }));
    return { total: p.total, currency: String(p.currency ?? '').toUpperCase(), period_end: p.period_end, lines: (p.lines?.data ?? []).map((l: any) => ({ description: l.description ?? 'usage', amount: l.amount })) };
  }
  async createCreditNote(a: { invoiceId: string; amountCents: number; reason: string; idempotencyKey: string }) {
    const n = await wrap(() => this.s.creditNotes.create({ invoice: a.invoiceId, amount: a.amountCents, reason: 'order_change', memo: a.reason }, { idempotencyKey: a.idempotencyKey }));
    return { id: n.id };
  }
  /** After a recovery Checkout(setup) completes: make the new payment method the default and retry the open invoice. */
  async applySetupSession(sessionId: string, subscriptionId: string) {
    const sess: any = await wrap(() => this.s.checkout.sessions.retrieve(sessionId, { expand: ['setup_intent'] }));
    const pm = sess.setup_intent?.payment_method as string | undefined;
    if (!pm) throw new StripeApiError('setup session has no payment method');
    const sub: any = await wrap(() => this.s.subscriptions.update(subscriptionId, { default_payment_method: pm }));
    await wrap(() => this.s.customers.update(typeof sub.customer === 'string' ? sub.customer : sub.customer.id, { invoice_settings: { default_payment_method: pm } }));
    const open = await wrap(() => this.s.invoices.list({ subscription: subscriptionId, status: 'open', limit: 1 }));
    if (open.data[0]) await wrap(() => this.s.invoices.pay(open.data[0].id));
  }
  async closeAndCharge(a: { subscriptionId: string; customerId: string }) {
    // A customer on a Stripe test clock lives in the clock's frozen time: cancelling at that instant gives a zero-length period and no usage invoice.
    // Advance the clock just past the usage first and wait until Stripe reports it 'ready' (real customers have no clock and skip this).
    const cust: any = await wrap(() => this.s.customers.retrieve(a.customerId));
    const clockId = typeof cust.test_clock === 'string' ? cust.test_clock : cust.test_clock?.id;
    if (clockId) {
      const clock: any = await wrap(() => this.s.testHelpers.testClocks.retrieve(clockId));
      await wrap(() => this.s.testHelpers.testClocks.advance(clockId, { frozen_time: clock.frozen_time + 3600 }));
      for (let i = 0; i < 45; i++) {
        const c: any = await wrap(() => this.s.testHelpers.testClocks.retrieve(clockId));
        if (c.status === 'ready') break;
        if (i === 44) throw new StripeApiError('Stripe test clock did not finish advancing; retry close');
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    const sub: any = await wrap(() => this.s.subscriptions.cancel(a.subscriptionId, { invoice_now: true }));
    let id = typeof sub.latest_invoice === 'string' ? sub.latest_invoice : sub.latest_invoice?.id;
    if (!id) id = (await wrap(() => this.s.invoices.list({ customer: a.customerId, limit: 5 }))).data.find((i) => i.total > 0)?.id;
    if (!id) throw new StripeApiError('no final invoice was created');
    let inv: any = await wrap(() => this.s.invoices.retrieve(id));
    if (inv.status === 'draft') inv = await wrap(() => this.s.invoices.finalizeInvoice(id));
    if (inv.status === 'open') { try { inv = await wrap(() => this.s.invoices.pay(id)); } catch (e: any) { const m = e?.message ?? ''; if (!/already paid|declined|card/i.test(m)) throw e; /* declined: invoice stays open; invoice.payment_failed webhook marks FAILED, earnings remain owed */ inv = await wrap(() => this.s.invoices.retrieve(id)); } }
    return { invoiceId: id as string, status: inv.status as string, amountPaid: (inv.amount_paid ?? 0) as number };
  }
  async customerClockTime(customerId: string) {
    const c: any = await wrap(() => this.s.customers.retrieve(customerId));
    const clock = typeof c.test_clock === 'string' ? c.test_clock : c.test_clock?.id;
    if (!clock) return null;
    return (await wrap(() => this.s.testHelpers.testClocks.retrieve(clock))).frozen_time as number;
  }
  async advanceTestClock(clockId: string, frozenTime: number) { await wrap(() => this.s.testHelpers.testClocks.advance(clockId, { frozen_time: frozenTime })); }

  constructEvent(raw: Buffer, signature: string | undefined): StripeEvent {
    if (!signature) throw new Error('missing signature');
    return this.s.webhooks.constructEvent(raw, signature, this.webhookSecret) as unknown as StripeEvent;
  }
}
