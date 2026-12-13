import Stripe from 'stripe';
const s = new Stripe(process.env.STRIPE_SECRET_KEY!);
const meter = (await s.billing.meters.list({ status: 'active', limit: 100 })).data.find((m) => m.event_name === 'vested_earned_cents')!;
const price = (await s.prices.list({ limit: 20, type: 'recurring', active: true })).data.find((p) => (p.recurring as any)?.meter === meter.id)!;
const cust = await s.customers.create({ name: 'VESTED demo checkout spike' });
const sess = await s.checkout.sessions.create({ mode: 'subscription', customer: cust.id, line_items: [{ price: price.id }], payment_method_collection: 'always', success_url: 'https://example.com/ok', cancel_url: 'https://example.com/no' });
console.log('CHECKOUT', sess.id, 'amount_total', sess.amount_total, 'pmc', sess.payment_method_collection, 'url?', !!sess.url);
