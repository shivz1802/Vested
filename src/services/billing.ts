import type { Db, Queryable } from '../db/db.js';
import { HttpError, Principal, audit, effectiveTerms, getAgreementFor, newId, partyOf } from './common.js';
import { StripeApiError, type StripeGateway } from '../stripe/gateway.js';
import { transition } from './accrual.js';
import { fmtMoney, type Currency } from '../domain/pricing.js';
import { config } from '../config.js';

// ---------- Checkout (hosted) ----------
export async function startCheckout(db: Db, stripe: StripeGateway, p: Principal, agreementId: string, opts: { testClock?: boolean } = {}) {
  const a = await getAgreementFor(db, p, agreementId);
  if (partyOf(p, a) !== 'client') throw new HttpError(403, 'only the client admin can authorize payment');
  if (a.status !== 'ACCEPTED') throw new HttpError(409, 'both parties must accept the agreement before payment authorization');
  if (a.payment_status === 'AUTHORIZED') throw new HttpError(409, 'payment already authorized');
  const { terms, version } = await effectiveTerms(db, a.id);
  const currency: Currency = terms.currency ?? 'USD';
  const { prices } = await stripe.ensureCatalog();
  const priceId = prices[currency]; // the subscription (and so every invoice) is in the agreement's currency
  if (!priceId) throw new HttpError(500, `no Stripe price configured for ${currency}`);
  let cust = (await db.query<any>('SELECT * FROM stripe_customers WHERE agreement_id=$1', [a.id])).rows[0];
  if (!cust) {
    const org = (await db.query<any>('SELECT name FROM organizations WHERE id=$1', [a.client_org_id])).rows[0];
    const created = await stripe.createCustomer({ name: org.name, email: p.email, agreementId: a.id, testClock: opts.testClock });
    await db.query('INSERT INTO stripe_customers(id,agreement_id,client_org_id,test_clock_id) VALUES ($1,$2,$3,$4) ON CONFLICT (agreement_id) DO NOTHING', [created.id, a.id, a.client_org_id, created.testClockId ?? null]);
    cust = (await db.query<any>('SELECT * FROM stripe_customers WHERE agreement_id=$1', [a.id])).rows[0];
  }
  const agency = (await db.query<any>('SELECT name FROM organizations WHERE id=$1', [a.agency_org_id])).rows[0];
  const consentText = `By confirming, you authorize ${agency.name} to charge this payment method monthly and off-session for reliability fees earned under agreement ${a.id} (v${version}), up to a maximum of ${fmtMoney(terms.max_fee_cents, currency)} (${currency}) over 30 days. Defect days are not billed.`;
  const s = await stripe.createCheckoutSession({ customerId: cust.id, priceId, agreementId: a.id, version, successUrl: `${config.publicUrl}/#/agreements/${a.id}?checkout=return`, cancelUrl: `${config.publicUrl}/#/agreements/${a.id}?checkout=cancelled`, consentText });
  await db.query('INSERT INTO checkout_sessions(id,agreement_id,version,kind,url) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING', [s.id, a.id, version, 'subscription', s.url]);
  await db.query(`UPDATE agreements SET payment_status='CHECKOUT_PENDING' WHERE id=$1 AND payment_status IN ('NONE','CHECKOUT_PENDING')`, [a.id]);
  await audit(db, p.userId, 'CHECKOUT_SESSION_CREATED', 'checkout_session', s.id, a.id, {});
  return { url: s.url, session_id: s.id };
}

export async function startPaymentRecovery(db: Db, stripe: StripeGateway, p: Principal, agreementId: string) {
  const a = await getAgreementFor(db, p, agreementId);
  if (partyOf(p, a) !== 'client') throw new HttpError(403, 'only the client admin can update the payment method');
  const sub = (await db.query<any>('SELECT * FROM stripe_subscriptions WHERE agreement_id=$1', [a.id])).rows[0];
  if (!sub) throw new HttpError(409, 'no subscription to recover');
  const { terms } = await effectiveTerms(db, a.id);
  const s = await stripe.createSetupSession({ customerId: sub.customer_id, subscriptionId: sub.id, agreementId: a.id, currency: terms.currency ?? 'USD', successUrl: `${config.publicUrl}/#/agreements/${a.id}?recovery=return`, cancelUrl: `${config.publicUrl}/#/agreements/${a.id}` });
  await db.query('INSERT INTO checkout_sessions(id,agreement_id,version,kind,url) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING', [s.id, a.id, a.current_version, 'setup', s.url]);
  return { url: s.url };
}

// ---------- Transactional outbox -> Stripe meter events ----------
const backoffMs = (attempts: number) => Math.min(2 ** attempts * 30_000, 3_600_000);

export async function processOutbox(db: Db, stripe: StripeGateway, nowArg?: Date, limit = 25) {
  // On the real clock, "is this row due?" is judged by the database's own clock, the one that stamped next_attempt_at, so app/DB clock skew of a few ms
  // can never make a just-created row look like it is in the future. An explicit `nowArg` (simulated time, backoff tests) overrides it.
  const now = nowArg ?? new Date();
  const dbNow = nowArg ? nowArg : null;
  const claimed = await db.tx(async (q) => {
    const r = await q.query<any>(`SELECT * FROM transactional_outbox WHERE (status='PENDING' AND next_attempt_at <= COALESCE($1::timestamptz, now())) OR (status='SENDING' AND lease_until < COALESCE($1::timestamptz, now())) ORDER BY created_at LIMIT $2 FOR UPDATE SKIP LOCKED`, [dbNow, limit]);
    for (const row of r.rows) await q.query(`UPDATE transactional_outbox SET status='SENDING', attempts=attempts+1, lease_until=COALESCE($2::timestamptz, now() + interval '120 seconds'), updated_at=now() WHERE id=$1`, [row.id, dbNow ? new Date(dbNow.getTime() + 120_000) : null]);
    return r.rows.map((x: any) => ({ ...x, attempts: x.attempts + 1 }));
  });
  const result = { sent: 0, retried: 0, rejected: 0, blocked: 0 };
  for (const ob of claimed) {
    try {
      const outcome = ob.kind === 'METER_EVENT' ? await sendMeter(db, stripe, ob, now) : ob.kind === 'METER_ADJUSTMENT' ? await adjust(db, stripe, ob) : await creditNote(db, stripe, ob);
      result[outcome]++;
    } catch (e: any) {
      const transient = e instanceof StripeApiError ? e.transient : true;
      if (!transient) { await db.query(`UPDATE transactional_outbox SET status='REJECTED', last_error=$2, lease_until=NULL, updated_at=now() WHERE id=$1`, [ob.id, String(e.message).slice(0, 400)]); await audit(db, 'system', 'OUTBOX_REJECTED', 'outbox', ob.id, ob.agreement_id, { error: e.message }); result.rejected++; }
      else if (ob.attempts >= 8) { await db.query(`UPDATE transactional_outbox SET status='BLOCKED', last_error=$2, lease_until=NULL, updated_at=now() WHERE id=$1`, [ob.id, 'retries exhausted: ' + String(e.message).slice(0, 300)]); result.blocked++; }
      else { await db.query(`UPDATE transactional_outbox SET status='PENDING', last_error=$2, next_attempt_at=$3, lease_until=NULL, updated_at=now() WHERE id=$1`, [ob.id, String(e.message).slice(0, 400), new Date(now.getTime() + backoffMs(ob.attempts))]); result.retried++; }
    }
  }
  return result;
}

async function sendMeter(db: Db, stripe: StripeGateway, ob: any, now: Date): Promise<'sent' | 'blocked'> {
  const identifier = ob.payload.identifier as string;
  const ag = (await db.query<any>('SELECT payment_status FROM agreements WHERE id=$1', [ob.agreement_id])).rows[0];
  const cust = (await db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [ob.agreement_id])).rows[0];
  if (!cust || ag.payment_status === 'CANCELLED') {
    await db.query(`UPDATE transactional_outbox SET status='BLOCKED', last_error=$2, lease_until=NULL, updated_at=now() WHERE id=$1`, [ob.id, 'no active Stripe subscription; earned amount preserved in ledger']);
    return 'blocked';
  }
  const already = (await db.query<any>('SELECT 1 FROM stripe_meter_events WHERE identifier=$1', [identifier])).rows[0];
  let resp = { identifier, created: Math.floor(now.getTime() / 1000) };
  // Stripe timestamp = actual submission time (always inside Stripe's accepted window); the original earning date lives in the ledger.
  // Timestamp is chosen once and persisted so every retry sends identical parameters (Stripe rejects a reused idempotency key with different params).
  // Uses the real wall clock, not `now`: in DEMO MODE `now` is a simulated product clock that can be in the future, which Stripe rejects.
  // A customer on a Stripe test clock lives in the clock's frozen time; events later than that are rejected as 'in future'.
  let ts: number;
  if (ob.payload.stripe_ts) ts = ob.payload.stripe_ts;
  else {
    ts = Math.floor(Math.min(now.getTime(), Date.now()) / 1000);
    const clockTime = await stripe.customerClockTime(cust.id);
    if (clockTime !== null) ts = Math.min(ts, clockTime);
  }
  if (!ob.payload.stripe_ts) await db.query(`UPDATE transactional_outbox SET payload = payload || $2::jsonb WHERE id=$1`, [ob.id, JSON.stringify({ stripe_ts: ts })]);
  if (!already) resp = await stripe.sendMeterEvent({ identifier, customerId: cust.id, valueCents: ob.payload.value, timestamp: ts });
  await db.tx(async (q) => {
    await q.query('INSERT INTO stripe_meter_events(id,identifier,outbox_id,ledger_id,agreement_id,stripe_customer_id,value_cents,stripe_timestamp,status,response) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (identifier) DO NOTHING', [newId('sme'), identifier, ob.id, ob.ledger_id, ob.agreement_id, cust.id, ob.payload.value, new Date(ts * 1000), 'SUBMITTED', JSON.stringify(resp)]);
    await q.query(`UPDATE transactional_outbox SET status='SENT', lease_until=NULL, last_error=NULL, updated_at=now() WHERE id=$1`, [ob.id]);
    const led = (await q.query<any>('SELECT contract_day_id FROM billing_ledger WHERE id=$1', [ob.ledger_id])).rows[0];
    const day = (await q.query<any>('SELECT * FROM contract_days WHERE id=$1 FOR UPDATE', [led.contract_day_id])).rows[0];
    if (['BILLABLE', 'BILLABLE_AFTER_REVIEW'].includes(day.state)) await transition(q, day, 'METER_SUBMITTED', `meter event ${identifier} accepted by Stripe`, 'system', { value_cents: ob.payload.value });
    await audit(q, 'system', 'METER_EVENT_SUBMITTED', 'stripe_meter_event', identifier, ob.agreement_id, { value_cents: ob.payload.value });
  });
  return 'sent';
}

async function adjust(db: Db, stripe: StripeGateway, ob: any): Promise<'sent' | 'blocked'> {
  const orig = (await db.query<any>('SELECT * FROM stripe_meter_events WHERE ledger_id=$1', [ob.payload.original_ledger_id])).rows[0];
  if (!orig) { await db.query(`UPDATE transactional_outbox SET status='BLOCKED', last_error='original meter event not found', lease_until=NULL WHERE id=$1`, [ob.id]); return 'blocked'; }
  try { await stripe.adjustMeterEvent(orig.identifier); }
  catch (e: any) {
    if (e instanceof StripeApiError && !e.transient) {
      await db.query(`UPDATE transactional_outbox SET status='BLOCKED', last_error=$2, lease_until=NULL, updated_at=now() WHERE id=$1`, [ob.id, `Stripe refused the adjustment (${e.message}); issue an invoice credit note instead`]);
      await audit(db, 'system', 'METER_ADJUSTMENT_REFUSED', 'outbox', ob.id, ob.agreement_id, { error: e.message });
      return 'blocked';
    }
    throw e;
  }
  await db.query(`UPDATE stripe_meter_events SET status='ADJUSTED' WHERE id=$1`, [orig.id]);
  await db.query(`UPDATE transactional_outbox SET status='SENT', lease_until=NULL, updated_at=now() WHERE id=$1`, [ob.id]);
  await audit(db, 'system', 'METER_EVENT_CANCELLED', 'stripe_meter_event', orig.identifier, ob.agreement_id, {});
  return 'sent';
}

async function creditNote(db: Db, stripe: StripeGateway, ob: any): Promise<'sent' | 'blocked'> {
  const inv = (await db.query<any>(`SELECT * FROM stripe_invoices WHERE agreement_id=$1 AND status IN ('open','paid') ORDER BY updated_at DESC LIMIT 1`, [ob.agreement_id])).rows[0];
  if (!inv) { await db.query(`UPDATE transactional_outbox SET status='BLOCKED', last_error='no finalized invoice to credit', lease_until=NULL WHERE id=$1`, [ob.id]); return 'blocked'; }
  await stripe.createCreditNote({ invoiceId: inv.id, amountCents: ob.payload.amount_cents, reason: 'Confirmed covered defect after invoicing', idempotencyKey: `credit-${ob.ledger_id}` });
  await db.query(`UPDATE transactional_outbox SET status='SENT', lease_until=NULL, updated_at=now() WHERE id=$1`, [ob.id]);
  await audit(db, 'system', 'CREDIT_NOTE_ISSUED', 'stripe_invoice', inv.id, ob.agreement_id, { amount_cents: ob.payload.amount_cents });
  return 'sent';
}

// ---------- Reconciliation + preview ----------
export async function reconcile(db: Queryable, stripe: StripeGateway, agreementId: string) {
  const led = (await db.query<any>(`SELECT COALESCE(SUM(CASE WHEN entry_type='ACCRUAL' THEN amount_cents ELSE -amount_cents END),0)::int c FROM billing_ledger WHERE agreement_id=$1`, [agreementId])).rows[0].c as number;
  const sub = (await db.query<any>(`SELECT COALESCE(SUM(value_cents),0)::int c FROM stripe_meter_events WHERE agreement_id=$1 AND status='SUBMITTED'`, [agreementId])).rows[0].c as number;
  const pend = (await db.query<any>(`SELECT COALESCE(SUM((payload->>'value')::int),0)::int c, count(*)::int n FROM transactional_outbox WHERE agreement_id=$1 AND kind='METER_EVENT' AND status IN ('PENDING','SENDING','BLOCKED','REJECTED')`, [agreementId])).rows[0];
  const cust = (await db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [agreementId])).rows[0];
  let stripeTotal: number | null = null;
  if (cust) { try { stripeTotal = await stripe.meterEventTotal(cust.id, 1704067200 /* 2024-01-01: Stripe rejects start_time=0 */, Math.floor(Date.now() / 1000) + 86400); } catch { stripeTotal = null; } }
  const currency = (await effectiveTerms(db, agreementId))?.terms.currency ?? 'USD';
  return { currency, ledger_net_cents: led, submitted_to_stripe_cents: sub, unsent_cents: pend.c, unsent_items: pend.n,
    stripe_reported_cents: stripeTotal, ledger_matches_submitted: led === sub + pend.c, stripe_matches_submitted: stripeTotal === null ? null : stripeTotal === sub,
    note: 'Stripe aggregates meter events asynchronously; a transient mismatch with stripe_reported_cents is expected until processing completes.' };
}

export async function invoicePreview(db: Db, stripe: StripeGateway, p: Principal, agreementId: string) {
  const a = await getAgreementFor(db, p, agreementId);
  const sub = (await db.query<any>('SELECT * FROM stripe_subscriptions WHERE agreement_id=$1', [a.id])).rows[0];
  if (!sub) throw new HttpError(409, 'no Stripe subscription yet');
  if (a.final_payment && a.final_payment !== 'NONE') throw new HttpError(409, 'This agreement is closed: the final invoice has been issued, so there is no upcoming invoice to preview. See the invoice list below.');
  const pv = await stripe.previewInvoice({ customerId: sub.customer_id, subscriptionId: sub.id });
  const rec = await reconcile(db, stripe, a.id);
  const currency = (await effectiveTerms(db, a.id)).terms.currency ?? 'USD';
  const sameCurrency = pv.currency === currency; // amounts in different currencies are never comparable
  const inSync = sameCurrency && pv.total === rec.submitted_to_stripe_cents;
  return { label: 'UPCOMING INVOICE PREVIEW — not a charge and not a payment', currency, stripe_currency: pv.currency, stripe_preview_total_cents: pv.total, lines: pv.lines, ledger_submitted_cents: rec.submitted_to_stripe_cents, in_sync: inSync,
    caveat: inSync ? null : !sameCurrency ? `Stripe is invoicing in ${pv.currency} but the agreement is in ${currency}. This must be fixed before closing.` : 'Preview differs from the Vested ledger. Stripe processes meter events asynchronously, so the preview may be stale. The ledger remains the source of truth.' };
}
