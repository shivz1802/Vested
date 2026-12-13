import type { Db, Queryable } from '../db/db.js';
import { emit } from '../notify/notifier.js';
import { audit, effectiveTerms, newId } from './common.js';
import type { StripeEvent, StripeGateway } from '../stripe/gateway.js';
import { tryActivate } from './agreements.js';
import { transition } from './accrual.js';

export const HANDLED = ['checkout.session.completed', 'checkout.session.expired', 'invoice.finalized', 'invoice.paid', 'invoice.payment_failed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted'];
/** Metered subscriptions charge nothing at checkout, so Stripe reports payment_status 'unpaid' with amount_total 0. The real proof is the subscription lookup (active + saved payment method). */
const sessionPaidOrFree = (o: any) => o.status === 'complete' && (['paid', 'no_payment_required'].includes(o.payment_status) || o.amount_total === 0);
const asDate = (s?: number | null) => (s ? new Date(s * 1000) : null);

/** Verify signature on the RAW body, persist event id, process idempotently. Throws on failure so the route returns 5xx and Stripe retries. */
export async function handleWebhook(db: Db, stripe: StripeGateway, raw: Buffer, signature: string | undefined): Promise<{ status: 'processed' | 'duplicate' | 'ignored' }> {
  const ev = stripe.constructEvent(raw, signature); // throws on bad signature
  const ins = await db.query('INSERT INTO stripe_webhook_events(event_id,type,stripe_created,payload) VALUES ($1,$2,$3,$4) ON CONFLICT (event_id) DO NOTHING RETURNING event_id', [ev.id, ev.type, ev.created, JSON.stringify(ev)]);
  const row = (await db.query<any>('SELECT status FROM stripe_webhook_events WHERE event_id=$1', [ev.id])).rows[0];
  if (!ins.rows[0] && row.status === 'PROCESSED') return { status: 'duplicate' };
  if (!HANDLED.includes(ev.type)) { await db.query(`UPDATE stripe_webhook_events SET status='PROCESSED', processed_at=now() WHERE event_id=$1`, [ev.id]); return { status: 'ignored' }; }
  try {
    const pre = await prefetch(stripe, ev);
    // Lock the event row for the whole dispatch: two concurrent deliveries of the same event serialize here, and the
    // second sees PROCESSED and stops (found by tests/race.test.ts). Status is set in the same transaction as the effects.
    const out = await db.tx(async (q) => {
      const cur = (await q.query<any>('SELECT status FROM stripe_webhook_events WHERE event_id=$1 FOR UPDATE', [ev.id])).rows[0];
      if (cur?.status === 'PROCESSED') return 'duplicate' as const;
      await dispatch(q, ev, pre);
      await q.query(`UPDATE stripe_webhook_events SET status='PROCESSED', processed_at=now(), last_error=NULL WHERE event_id=$1`, [ev.id]);
      return 'processed' as const;
    });
    return { status: out };
  } catch (e: any) {
    await db.query(`UPDATE stripe_webhook_events SET status='FAILED', attempts=attempts+1, last_error=$2 WHERE event_id=$1`, [ev.id, String(e?.message).slice(0, 400)]);
    throw e;
  }
}

/** Network lookups happen BEFORE the DB transaction: we verify state at Stripe rather than trusting the payload alone. */
async function prefetch(stripe: StripeGateway, ev: StripeEvent) {
  const o = ev.data.object;
  if (ev.type === 'checkout.session.completed' && o.mode === 'subscription' && o.subscription && sessionPaidOrFree(o)) return { sub: await stripe.retrieveSubscription(typeof o.subscription === 'string' ? o.subscription : o.subscription.id) };
  return {};
}

async function agreementForCustomer(q: Queryable, customerId: string) {
  return (await q.query<any>('SELECT a.* FROM stripe_customers c JOIN agreements a ON a.id=c.agreement_id WHERE c.id=$1', [customerId])).rows[0];
}
async function notify(q: Queryable, a: any, kind: string, msg: string) {
  for (const org of [a.agency_org_id, a.client_org_id]) await q.query('INSERT INTO notifications(id,org_id,agreement_id,kind,message) VALUES ($1,$2,$3,$4,$5)', [newId('ntf'), org, a.id, kind, msg]);
}
async function upsertSub(q: Queryable, ev: StripeEvent, a: any, s: { id: string; status: string; customer: string; default_payment_method?: string | null; current_period_start?: number; current_period_end?: number }, checkoutSession?: string) {
  const cur = (await q.query<any>('SELECT * FROM stripe_subscriptions WHERE agreement_id=$1 FOR UPDATE', [a.id])).rows[0];
  if (!cur) {
    await q.query('INSERT INTO stripe_subscriptions(id,agreement_id,customer_id,status,default_payment_method,current_period_start,current_period_end,last_event_created,checkout_session_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [s.id, a.id, s.customer, s.status, s.default_payment_method ?? null, asDate(s.current_period_start), asDate(s.current_period_end), ev.created, checkoutSession ?? null]);
    return true;
  }
  if (ev.created < Number(cur.last_event_created)) return false; // stale / out-of-order: ignore
  await q.query('UPDATE stripe_subscriptions SET status=$2, default_payment_method=COALESCE($3,default_payment_method), current_period_start=COALESCE($4,current_period_start), current_period_end=COALESCE($5,current_period_end), last_event_created=$6, checkout_session_id=COALESCE($7,checkout_session_id), updated_at=now() WHERE agreement_id=$1', [a.id, s.status, s.default_payment_method ?? null, asDate(s.current_period_start), asDate(s.current_period_end), ev.created, checkoutSession ?? null]);
  return true;
}

async function dispatch(q: Queryable, ev: StripeEvent, pre: any) {
  const o = ev.data.object;
  switch (ev.type) {
    case 'checkout.session.completed': {
      const sess = (await q.query<any>('SELECT * FROM checkout_sessions WHERE id=$1', [o.id])).rows[0];
      if (!sess) return; // not a session we created
      const a = (await q.query<any>('SELECT * FROM agreements WHERE id=$1 FOR UPDATE', [sess.agreement_id])).rows[0];
      await q.query(`UPDATE checkout_sessions SET status='COMPLETED' WHERE id=$1`, [o.id]);
      if (sess.kind === 'setup') { await audit(q, 'stripe', 'PAYMENT_METHOD_RECOVERY_COMPLETED', 'checkout_session', o.id, a.id, {}); return; }
      if (!sessionPaidOrFree(o)) { await audit(q, 'stripe', 'CHECKOUT_COMPLETED_WITHOUT_PAYMENT', 'checkout_session', o.id, a.id, { payment_status: o.payment_status }); return; }
      const sub = pre.sub;
      const ok = sub && ['active', 'trialing'].includes(sub.status) && !!sub.default_payment_method;
      await upsertSub(q, ev, a, sub, o.id);
      // Fail closed: the subscription must bill in the agreement's currency, or nothing is authorized.
      const agreed = (await effectiveTerms(q, a.id)).terms.currency ?? 'USD';
      if (ok && sub.currency !== agreed) {
        await q.query(`UPDATE agreements SET payment_status='REQUIRES_ATTENTION' WHERE id=$1`, [a.id]);
        await audit(q, 'stripe', 'PAYMENT_CURRENCY_MISMATCH', 'agreement', a.id, a.id, { agreement_currency: agreed, subscription_currency: sub.currency || 'unknown', subscription: sub.id });
        return;
      }
      if (!ok) { await q.query(`UPDATE agreements SET payment_status='REQUIRES_ATTENTION' WHERE id=$1`, [a.id]); await audit(q, 'stripe', 'PAYMENT_AUTHORIZATION_NOT_VERIFIED', 'agreement', a.id, a.id, { status: sub?.status }); return; }
      if (a.payment_status !== 'AUTHORIZED') {
        await q.query(`UPDATE agreements SET payment_status='AUTHORIZED', payment_authorized_at=COALESCE(payment_authorized_at, now()) WHERE id=$1`, [a.id]);
        await audit(q, 'stripe', 'PAYMENT_AUTHORIZED', 'agreement', a.id, a.id, { subscription: sub.id, verified: 'webhook + subscription retrieved from Stripe' });
      }
      await tryActivate(q, a.id);
      return;
    }
    case 'checkout.session.expired': {
      const sess = (await q.query<any>('SELECT * FROM checkout_sessions WHERE id=$1', [o.id])).rows[0];
      if (!sess) return;
      await q.query(`UPDATE checkout_sessions SET status='EXPIRED' WHERE id=$1 AND status='OPEN'`, [o.id]);
      await q.query(`UPDATE agreements SET payment_status='NONE' WHERE id=$1 AND payment_status='CHECKOUT_PENDING' AND NOT EXISTS (SELECT 1 FROM checkout_sessions WHERE agreement_id=$1 AND status='OPEN')`, [sess.agreement_id]);
      await audit(q, 'stripe', 'CHECKOUT_EXPIRED', 'checkout_session', o.id, sess.agreement_id, {});
      return;
    }
    case 'customer.subscription.created': case 'customer.subscription.updated': case 'customer.subscription.deleted': {
      const custId = typeof o.customer === 'string' ? o.customer : o.customer?.id;
      const a = await agreementForCustomer(q, custId);
      if (!a) return;
      const status = ev.type === 'customer.subscription.deleted' ? 'canceled' : o.status;
      const applied = await upsertSub(q, ev, a, { id: o.id, status, customer: custId, default_payment_method: typeof o.default_payment_method === 'string' ? o.default_payment_method : null, current_period_start: o.current_period_start, current_period_end: o.current_period_end });
      if (!applied) return;
      // Close and charge cancels the subscription on purpose (invoice_now); that is the planned end, not an alarm.
      if (status === 'canceled' && a.final_payment && a.final_payment !== 'NONE') { await audit(q, 'stripe', 'SUBSCRIPTION_ENDED_BY_CLOSE', 'stripe_subscription', o.id, a.id, {}); return; }
      if (status === 'canceled') { await q.query(`UPDATE agreements SET payment_status='CANCELLED' WHERE id=$1`, [a.id]); await notify(q, a, 'SUBSCRIPTION_CANCELLED', 'Billing subscription cancelled. Earned fees are preserved; new usage will not be submitted.'); await audit(q, 'stripe', 'SUBSCRIPTION_CANCELLED', 'agreement', a.id, a.id, {}); }
      else if (['past_due', 'unpaid'].includes(status)) { await q.query(`UPDATE agreements SET payment_status='REQUIRES_ATTENTION' WHERE id=$1 AND payment_status='AUTHORIZED'`, [a.id]); }
      else if (status === 'active') await q.query(`UPDATE agreements SET payment_status='AUTHORIZED' WHERE id=$1 AND payment_status='REQUIRES_ATTENTION'`, [a.id]); // recovery only; never first-time authorization
      return;
    }
    case 'invoice.finalized': case 'invoice.paid': case 'invoice.payment_failed': {
      const custId = typeof o.customer === 'string' ? o.customer : o.customer?.id;
      const a = await agreementForCustomer(q, custId);
      if (!a) return;
      const prev = (await q.query<any>('SELECT * FROM stripe_invoices WHERE id=$1 FOR UPDATE', [o.id])).rows[0];
      if (prev && ev.created < Number(prev.last_event_created)) return; // out-of-order: older than what we hold
      const lp = o.lines?.data?.[0]?.period;
      const pStart = asDate(lp?.start ?? o.period_start), pEnd = asDate(lp?.end ?? o.period_end);
      const status = ev.type === 'invoice.paid' ? (o.status === 'paid' ? 'paid' : prev?.status ?? 'open') : o.status;
      if (ev.type === 'invoice.paid' && o.status !== 'paid') { await audit(q, 'stripe', 'INVOICE_PAID_EVENT_NOT_VERIFIED', 'stripe_invoice', o.id, a.id, { status: o.status }); return; }
      const usage = pStart && pEnd ? (await q.query<any>(`SELECT COALESCE(SUM(value_cents),0)::int c FROM stripe_meter_events WHERE agreement_id=$1 AND status='SUBMITTED' AND stripe_timestamp >= $2 AND stripe_timestamp < $3`, [a.id, pStart, pEnd])).rows[0].c as number : null;
      const lineTotal = Array.isArray(o.lines?.data) && o.lines.data.length ? o.lines.data.reduce((t: number, l: any) => t + (l.amount ?? 0), 0) : null;
      // Amounts are only comparable in the same currency: an invoice in another currency can never count as reconciled.
      const invCurrency = o.currency ? String(o.currency).toUpperCase() : null;
      const agreed = (await effectiveTerms(q, a.id)).terms.currency ?? 'USD';
      const currencyMismatch = invCurrency !== null && invCurrency !== agreed;
      if (currencyMismatch) await audit(q, 'stripe', 'INVOICE_CURRENCY_MISMATCH', 'stripe_invoice', o.id, a.id, { agreement_currency: agreed, invoice_currency: invCurrency });
      const reconciled = currencyMismatch ? false : usage !== null && lineTotal !== null ? usage === lineTotal : null;
      await q.query(`INSERT INTO stripe_invoices(id,agreement_id,customer_id,subscription_id,status,amount_due,amount_paid,period_start,period_end,ledger_total_cents,reconciled,last_event_created,currency)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (id) DO UPDATE SET status=EXCLUDED.status, amount_due=EXCLUDED.amount_due, amount_paid=EXCLUDED.amount_paid, period_start=EXCLUDED.period_start, period_end=EXCLUDED.period_end, ledger_total_cents=EXCLUDED.ledger_total_cents, reconciled=EXCLUDED.reconciled, last_event_created=EXCLUDED.last_event_created, currency=COALESCE(EXCLUDED.currency, stripe_invoices.currency), updated_at=now()`,
        [o.id, a.id, custId, typeof o.subscription === 'string' ? o.subscription : null, status, o.amount_due ?? null, o.amount_paid ?? null, pStart, pEnd, usage, reconciled, ev.created, invCurrency]);
      // V2: ONLY the final invoice created at close can mark the agreement PAID (a $0 setup invoice never can).
      // An amount in another currency is never recorded as the agreed fee being paid: it stays flagged for a human.
      if (ev.type !== 'invoice.finalized' && !currencyMismatch) {
        const isFinal = o.id === a.final_invoice_id || (a.final_payment === 'CLOSING' && !a.final_invoice_id && o.billing_reason === 'subscription_cancel');
        if (isFinal) {
          if (ev.type === 'invoice.paid' && o.status === 'paid' && (o.amount_paid ?? 0) > 0) {
            const won = await q.query(`UPDATE agreements SET final_payment='PAID', final_invoice_id=$2, final_amount_cents=$3, status='COMPLETED' WHERE id=$1 AND final_payment<>'PAID' RETURNING id`, [a.id, o.id, o.amount_paid]);
            if (won.rows[0]) await audit(q, 'stripe', 'FINAL_INVOICE_PAID', 'stripe_invoice', o.id, a.id, { amount_paid: o.amount_paid }); // once, however many events report it
          } else if (ev.type === 'invoice.payment_failed') {
            await q.query(`UPDATE agreements SET final_payment='FAILED', final_invoice_id=$2 WHERE id=$1 AND final_payment<>'PAID'`, [a.id, o.id]);
            await audit(q, 'stripe', 'FINAL_INVOICE_FAILED', 'stripe_invoice', o.id, a.id, {});
          }
        }
      }
      if (pStart && pEnd) {
        const days = (await q.query<any>(`SELECT d.* FROM contract_days d JOIN billing_ledger l ON l.contract_day_id=d.id AND l.entry_type='ACCRUAL' JOIN stripe_meter_events m ON m.ledger_id=l.id WHERE d.agreement_id=$1 AND m.status='SUBMITTED' AND m.stripe_timestamp >= $2 AND m.stripe_timestamp < $3 ORDER BY d.day_index`, [a.id, pStart, pEnd])).rows;
        for (const d of days) {
          if (d.state === 'METER_SUBMITTED') await transition(q, d, 'INVOICED', `included in Stripe invoice ${o.id}`, 'stripe');
          if (status === 'paid' && !currencyMismatch && d.state === 'INVOICED') await transition(q, d, 'PAID', `Stripe invoice ${o.id} paid (verified status=paid)`, 'stripe');
        }
      }
      if (ev.type === 'invoice.payment_failed') {
        await q.query(`UPDATE agreements SET payment_status='REQUIRES_ATTENTION' WHERE id=$1 AND payment_status='AUTHORIZED'`, [a.id]);
        await q.query(`UPDATE organizations SET payment_health='REQUIRES_ATTENTION' WHERE id=$1`, [a.client_org_id]);
        await emit(q, 'PAYMENT_FAILED', { key: `payment_failed:${o.id}`, agreementId: a.id, message: `Payment for invoice ${o.id} failed. Earned fees are preserved; the client must update their payment method.` });
        await audit(q, 'stripe', 'INVOICE_PAYMENT_FAILED', 'stripe_invoice', o.id, a.id, {});
      } else if (ev.type === 'invoice.paid') {
        await audit(q, 'stripe', 'INVOICE_PAID', 'stripe_invoice', o.id, a.id, { amount_paid: o.amount_paid, ledger_usage_cents: usage, reconciled });
        await emit(q, 'INVOICE_PAID', { key: `invoice_paid:${o.id}`, agreementId: a.id, message: `Invoice ${o.id} was paid (verified by Stripe).` });
        const unpaid = (await q.query<any>(`SELECT 1 FROM stripe_invoices WHERE customer_id=$1 AND status='open'`, [custId])).rows[0];
        if (!unpaid) { await q.query(`UPDATE organizations SET payment_health='OK' WHERE id=$1`, [a.client_org_id]); await q.query(`UPDATE agreements SET payment_status='AUTHORIZED' WHERE id=$1 AND payment_status='REQUIRES_ATTENTION'`, [a.id]); }
      }
      return;
    }
  }
}
