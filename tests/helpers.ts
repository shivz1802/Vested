import { openDb, type Db } from '../src/db/db.js';
import { seedBase, IDS, DEMO_TERMS } from '../src/seed.js';
import { FakeStripe } from '../src/stripe/fakeGateway.js';
import { loadPrincipal } from '../src/services/common.js';
import { createAgreement, acceptAgreement } from '../src/services/agreements.js';
import { startCheckout } from '../src/services/billing.js';
import { handleWebhook } from '../src/services/webhooks.js';
import { demoDeploy } from '../src/services/demo.js';
import type { StripeEvent } from '../src/stripe/gateway.js';

export { IDS, DEMO_TERMS };
export interface Ctx { db: Db; stripe: FakeStripe; n: number }
export async function ctx(): Promise<Ctx> {
  const db = await openDb({ memory: true });
  await seedBase(db);
  return { db, stripe: new FakeStripe(), n: 1_800_000_000 };
}
export const P = (c: Ctx, id: string) => loadPrincipal(c.db, id).then((p) => p!);

let evN = 0;
export function evt(c: Ctx, type: string, object: any, created?: number): StripeEvent { return { id: `evt_${++evN}`, type, created: created ?? ++c.n, data: { object } }; }
export async function deliver(c: Ctx, e: StripeEvent) { const { payload, signature } = c.stripe.sign(e); return handleWebhook(c.db, c.stripe, Buffer.from(payload), signature); }

export async function propose(c: Ctx, over: any = {}, accept = true) {
  const { id } = await createAgreement(c.db, await P(c, IDS.ada), { ...DEMO_TERMS(), ...over });
  if (accept) { await acceptAgreement(c.db, await P(c, IDS.ada), id, 1); await acceptAgreement(c.db, await P(c, IDS.priya), id, 1); }
  return id;
}
/** Hosted checkout + verified webhook. Returns ids. */
export async function authorize(c: Ctx, agreementId: string, subId = 'sub_' + agreementId) {
  const { session_id } = await startCheckout(c.db, c.stripe, await P(c, IDS.priya), agreementId);
  const cust = (await c.db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [agreementId])).rows[0].id;
  c.stripe.addSubscription(subId, cust);
  await deliver(c, evt(c, 'checkout.session.completed', { id: session_id, mode: 'subscription', payment_status: 'unpaid', status: 'complete', amount_total: 0, subscription: subId, customer: cust }));
  return { session_id, cust, subId };
}
export async function activeAgreement(c: Ctx, over: any = {}) {
  const id = await propose(c, over); const pay = await authorize(c, id); await demoDeploy(c.db, id);
  return { id, ...pay };
}
export const day = async (c: Ctx, id: string) => (await c.db.query<any>('SELECT * FROM contract_days WHERE agreement_id=$1 ORDER BY day_index', [id])).rows;
export const ledgerNet = async (c: Ctx, id: string) => (await c.db.query<any>(`SELECT COALESCE(SUM(CASE WHEN entry_type='ACCRUAL' THEN amount_cents ELSE -amount_cents END),0)::int n FROM billing_ledger WHERE agreement_id=$1`, [id])).rows[0].n as number;
export const incidentId = async (c: Ctx) => (await c.db.query<any>(`SELECT id FROM incidents WHERE ref='INC-001'`)).rows[0]?.id as string;

/** Cookie header from a response's Set-Cookie lines (session + CSRF cookie). */
export const jar = (r: Response) => r.headers.getSetCookie().map((x) => x.split(';')[0]).filter((x) => !/=$/.test(x)).join('; ');
/** The CSRF token a browser would read from the `vcsrf` cookie. */
export const csrfOf = (cookie: string) => /(?:^|;\s*)vcsrf=([^;]+)/.exec(cookie)?.[1] ?? '';
