// Live sandbox check of RealStripe.closeAndCharge (the V2 close path). Test keys only.
import Stripe from 'stripe';
import { RealStripe } from '../src/stripe/realGateway.js';
const s = new Stripe(process.env.STRIPE_SECRET_KEY!);
const db: any = { query: async () => ({ rows: [] }) };
const g = new RealStripe(db);
const meter = (await s.billing.meters.list({ status: 'active', limit: 100 })).data.find((m) => m.event_name === 'vested_earned_cents')!;
const prod = await s.products.create({ name: 'VESTED close spike' });
const price = await s.prices.create({ product: prod.id, currency: 'usd', unit_amount: 1, recurring: { interval: 'month', usage_type: 'metered', meter: meter.id } });
for (const [label, card] of [['FAIL 0341', 'tok_chargeCustomerFail']] as const) {
  const cust = await s.customers.create({ name: `VESTED close spike ${label}` });
  const pm = await s.paymentMethods.attach((await s.paymentMethods.create({ type: 'card', card: { token: card } })).id, { customer: cust.id });
  await s.customers.update(cust.id, { invoice_settings: { default_payment_method: pm.id } });
  const sub = await s.subscriptions.create({ customer: cust.id, items: [{ price: price.id }] });
  await s.billing.meterEvents.create({ event_name: 'vested_earned_cents', payload: { stripe_customer_id: cust.id, value: '270000' }, identifier: `vested_closespike_${cust.id}` });
  await new Promise((r) => setTimeout(r, 90000));
  try { console.log(label, JSON.stringify(await g.closeAndCharge({ subscriptionId: sub.id, customerId: cust.id }))); } catch (e: any) { console.log(label, 'ERR', e.message); }
}
