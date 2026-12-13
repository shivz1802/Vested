import type { Db } from '../db/db.js';
import { HttpError, Principal, audit, getAgreementFor, partyOf } from './common.js';
import type { StripeGateway } from '../stripe/gateway.js';
import { processOutbox, reconcile } from './billing.js';
import { agreementNow, escalateStaleReviews } from './reviews.js';

/** R11: window over, nothing undecided, nothing unsent, Stripe's count == our ledger. */
export async function closeStatus(db: Db, stripe: StripeGateway, p: Principal, agreementId: string) {
  await getAgreementFor(db, p, agreementId); // tenant check before any write
  await escalateStaleReviews(db, agreementId);
  const a = await getAgreementFor(db, p, agreementId);
  const days = (await db.query<any>(`SELECT state, count(*)::int n FROM contract_days WHERE agreement_id=$1 GROUP BY state`, [a.id])).rows;
  const n = (...s: string[]) => days.filter((d: any) => s.includes(d.state)).reduce((t: number, d: any) => t + d.n, 0);
  const undecided = n('PENDING', 'PROVISIONALLY_HEALTHY', 'INCIDENT_PAUSED', 'UNDER_REVIEW', 'BILLABLE', 'BILLABLE_AFTER_REVIEW');
  const rec = await reconcile(db, stripe, a.id);
  const sub = (await db.query<any>('SELECT id FROM stripe_subscriptions WHERE agreement_id=$1', [a.id])).rows[0];
  const reasons: string[] = [];
  if (a.status !== 'ACTIVE' && a.status !== 'COMPLETED') reasons.push('agreement is not active');
  if (a.final_payment !== 'NONE') reasons.push(`already closed (${a.final_payment})`);
  if (!sub) reasons.push('no Stripe subscription');
  if (undecided > 0) reasons.push(`${undecided} day(s) not final yet (window, 24h report period, open incident or undecided review)`);
  if (rec.unsent_items > 0) reasons.push(`${rec.unsent_items} usage report(s) not yet sent to Stripe`);
  if (rec.stripe_reported_cents === null || rec.stripe_reported_cents !== rec.ledger_net_cents) reasons.push(`Waiting for Stripe to count… (Stripe ${rec.stripe_reported_cents ?? '?'} vs ledger ${rec.ledger_net_cents})`);
  if (sub && a.final_payment === 'NONE') { // never charge in a currency other than the agreed one
    const s = await stripe.retrieveSubscription(sub.id).catch(() => null);
    if (s && s.currency !== rec.currency) reasons.push(`Stripe subscription bills in ${s.currency || 'an unknown currency'} but the agreement is in ${rec.currency}`);
  }
  return { can_close: reasons.length === 0, reasons, currency: rec.currency, ledger_cents: rec.ledger_net_cents, stripe_cents: rec.stripe_reported_cents, final_payment: a.final_payment, final_invoice_id: a.final_invoice_id };
}

export async function closeAndCharge(db: Db, stripe: StripeGateway, p: Principal, agreementId: string) {
  const a = await getAgreementFor(db, p, agreementId);
  if (!['agency', 'client'].includes(partyOf(p, a) as string)) throw new HttpError(403, 'only a party to the agreement can close it');
  for (let i = 0; i < 4; i++) await processOutbox(db, stripe).catch(() => {}); // drain usage reports (25 per pass)
  const st = await closeStatus(db, stripe, p, agreementId);
  if (!st.can_close) throw new HttpError(409, 'Close is locked: ' + st.reasons.join('; '));
  // claim the close exactly once (concurrent clicks)
  const claimed = await db.query(`UPDATE agreements SET final_payment='CLOSING' WHERE id=$1 AND final_payment='NONE' RETURNING id`, [a.id]);
  if (!claimed.rows.length) throw new HttpError(409, 'close already in progress');
  const sub = (await db.query<any>('SELECT id FROM stripe_subscriptions WHERE agreement_id=$1', [a.id])).rows[0];
  const cust = (await db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [a.id])).rows[0];
  try {
    const r = await stripe.closeAndCharge({ subscriptionId: sub.id, customerId: cust.id });
    await db.query(`UPDATE agreements SET final_invoice_id=COALESCE(final_invoice_id,$2), final_amount_cents=COALESCE(final_amount_cents,$3) WHERE id=$1`, [a.id, r.invoiceId, st.ledger_cents]);
    await audit(db, p.userId ?? 'user', 'CLOSE_AND_CHARGE', 'agreement', a.id, a.id, { invoice: r.invoiceId, status: r.status, ledger_cents: st.ledger_cents });
    // PAID is set only by the verified invoice.paid webhook for THIS invoice (see webhooks.ts).
    return { final_invoice_id: r.invoiceId, stripe_status: r.status, amount_paid: r.amountPaid, awaiting_webhook: true, as_of: agreementNow(a).toISOString() };
  } catch (e) {
    await db.query(`UPDATE agreements SET final_payment='NONE' WHERE id=$1 AND final_invoice_id IS NULL`, [a.id]); // safe to retry: nothing was charged
    throw e;
  }
}

/**
 * V2: a day with missing/contradictory health data (PENDING + health UNKNOWN) is NEVER billed automatically. The designated reviewers decide:
 * all designated reviewers agree -> done. If they split or one is silent, after 7 days past the day's end any single designated reviewer
 * decides (escalation). Votes are append-only.
 */
export async function voteUnknownDay(db: Db, p: Principal, agreementId: string, dayIndex: number, healthy: boolean, note?: string) {
  const { effectiveTerms, newId } = await import('./common.js');
  const { primaryIds } = await import('../domain/adjudication.js'); // UNKNOWN-day votes stay with the primary seats (no backup hand-off)
  const { transition, finalizeAccrual } = await import('./accrual.js');
  return db.tx(async (q) => {
    const a = await getAgreementFor(q, p, agreementId, { forUpdate: true });
    const { terms } = await effectiveTerms(q, a.id);
    const ids = primaryIds(terms.reviewers);
    if (!ids.includes(p.userId)) throw new HttpError(403, 'you are not a designated reviewer for this agreement');
    const day = (await q.query<any>('SELECT * FROM contract_days WHERE agreement_id=$1 AND day_index=$2 FOR UPDATE', [a.id, dayIndex])).rows[0];
    if (!day || day.state !== 'PENDING' || day.health !== 'UNKNOWN') throw new HttpError(409, 'this day is not an UNKNOWN day awaiting review');
    if (new Date(day.window_end).getTime() > agreementNow(a).getTime()) throw new HttpError(409, 'the day has not ended yet');
    const dup = await q.query('SELECT 1 FROM unknown_day_votes WHERE agreement_id=$1 AND day_index=$2 AND voter_user_id=$3', [a.id, dayIndex, p.userId]);
    if (dup.rows[0]) throw new HttpError(409, 'you have already voted on this day');
    await q.query('INSERT INTO unknown_day_votes(id,agreement_id,day_index,voter_user_id,healthy,note) VALUES ($1,$2,$3,$4,$5,$6)', [newId('uv'), a.id, dayIndex, p.userId, healthy, note ?? null]);
    const votes = (await q.query<any>('SELECT voter_user_id, healthy FROM unknown_day_votes WHERE agreement_id=$1 AND day_index=$2', [a.id, dayIndex])).rows;
    const escalated = agreementNow(a).getTime() >= new Date(day.window_end).getTime() + 7 * 86400_000;
    const agree = votes.length === ids.length && votes.every((v: any) => v.healthy === votes[0].healthy);
    if (!agree && !(escalated && votes.length >= 1)) return { status: 'PENDING', votes: votes.length, needed: ids.length, note: 'both designated reviewers must agree; after 7 days a single designated reviewer decides' };
    const result = agree ? votes[0].healthy : healthy;
    if (result) await finalizeAccrual(q, day, 'BILLABLE_AFTER_REVIEW', `UNKNOWN day marked healthy by reviewer${agree ? 's' : ' (7-day escalation)'}`, p.userId, agreementNow(a));
    else await transition(q, day, 'EXCLUDED_CONFIRMED_DEFECT', `UNKNOWN day marked not healthy by reviewer${agree ? 's' : ' (7-day escalation)'}; never billed`, p.userId);
    await audit(q, p.userId, 'UNKNOWN_DAY_DECIDED', 'contract_day', day.id, a.id, { day: dayIndex, healthy: result, escalated: !agree });
    return { status: result ? 'BILLABLE' : 'EXCLUDED', votes: votes.length };
  });
}
