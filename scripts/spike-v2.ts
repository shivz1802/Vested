// V2 spikes 1,3,4 against the Stripe SANDBOX (test keys only). Run: npx tsx --env-file=.env scripts/spike-v2.ts
import Stripe from 'stripe';
const key = process.env.STRIPE_SECRET_KEY!;
if (!/^(sk|rk)_test_/.test(key)) throw new Error('test keys only');
const s = new Stripe(key);
const t0 = Date.now(); const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const id = Math.random().toString(36).slice(2, 8);
const meters = await s.billing.meters.list({ status: 'active', limit: 100 });
let meter = meters.data.find((m) => m.event_name === 'vested_earned_cents');
if (!meter) meter = await s.billing.meters.create({ display_name: 'VESTED earned cents', event_name: 'vested_earned_cents', default_aggregation: { formula: 'sum' } });
log(`SPIKE1 meter ${meter.id} agg=${meter.default_aggregation.formula}`);
const prod = await s.products.create({ name: `VESTED Reliability fee spike ${id}` });
const price = await s.prices.create({ product: prod.id, currency: 'usd', unit_amount: 1, billing_scheme: 'per_unit', recurring: { interval: 'month', usage_type: 'metered', meter: meter.id } });
log(`SPIKE1 price ${price.id}`);
const cust = await s.customers.create({ name: `VESTED demo spike ${id}` });
const pm = await s.paymentMethods.attach((await s.paymentMethods.create({ type: 'card', card: { token: 'tok_visa' } })).id, { customer: cust.id });
await s.customers.update(cust.id, { invoice_settings: { default_payment_method: pm.id } });
const sub = await s.subscriptions.create({ customer: cust.id, items: [{ price: price.id }] });
log(`sub ${sub.id} ${sub.status}`);
const days = [10000, 10000, 10000];
for (let i = 0; i < days.length; i++) {
  const ident = `vested_spike${id}_${i + 1}`;
  for (let r = 0; r < 2; r++) await s.billing.meterEvents.create({ event_name: 'vested_earned_cents', identifier: ident, payload: { stripe_customer_id: cust.id, value: String(days[i]) } }, { idempotencyKey: `${ident}-${r}` }).catch((e: any) => log(`dup ${ident} -> ${e.message}`));
}
log('SPIKE3 sent 3 events (each twice, same identifier)');
let total = 0;
for (let n = 0; n < 40; n++) {
  const now = Math.floor(Date.now() / 1000);
  const D = 86400;
  const sums = await s.billing.meters.listEventSummaries(meter.id, { customer: cust.id, start_time: Math.floor((now - D) / D) * D, end_time: Math.ceil((now + 60) / D) * D, value_grouping_window: 'day' });
  total = sums.data.reduce((a, x) => a + x.aggregated_value, 0);
  if (total >= 30000) break;
  await new Promise((r) => setTimeout(r, 5000));
}
log(`SPIKE3 summaries total=${total} (want 30000)`);
const canc: any = await s.subscriptions.cancel(sub.id, { invoice_now: true });
log(`SPIKE4 cancelled status=${canc.status} latest_invoice=${canc.latest_invoice}`);
const invs = await s.invoices.list({ customer: cust.id, limit: 5 });
for (const i of invs.data) log(`  invoice ${i.id} status=${i.status} total=${i.total} paid=${i.amount_paid} lines=${i.lines.data.map((l) => l.amount).join(',')}`);
let inv = invs.data.find((i) => i.total > 0);
if (inv && inv.status === 'draft') inv = await s.invoices.finalizeInvoice(inv.id);
if (inv && inv.status === 'open') { inv = await s.invoices.pay(inv.id); }
log(`SPIKE4 final invoice ${inv?.id} status=${inv?.status} paid=${inv?.amount_paid}`);
const evs = await s.events.list({ types: ['invoice.paid', 'invoice.payment_failed'], limit: 5 });
log(`recent events: ${evs.data.map((e) => e.type + ':' + (e.data.object as any).id).join(', ')}`);
