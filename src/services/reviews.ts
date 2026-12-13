import type { Db, Queryable } from '../db/db.js';
import { emit } from '../notify/notifier.js';
import { HttpError, Principal, audit, effectiveTerms, getAgreementFor, newId } from './common.js';
import { resolveReview, designatedIds, primaryIds, backupIds, withHandoffs, addUtcBusinessDays, HANDOFF_BUSINESS_DAYS, ESCALATION_DAYS, type Outcome, type Decision, type ReviewerConfig } from '../domain/adjudication.js';
import { finalizeAccrual, transition } from './accrual.js';
import { overlaps } from '../domain/pricing.js';

export const agreementNow = (a: { sim_now: Date | null }) => (a.sim_now ? new Date(a.sim_now) : new Date());

/** Human adjudication. AI is never an input to this function. */
export async function submitReview(db: Db, p: Principal, args: { incidentId: string; agreementId: string; outcome: Outcome; note?: string }) {
  // Settle lazy deadlines (hand-offs, escalation) in their own transaction first, so a hand-off is recorded even when this vote is then refused.
  // System work only: it reveals nothing and is a no-op for unknown ids; the tenant check follows below.
  await escalateStaleReviews(db, args.agreementId);
  return db.tx(async (q) => {
    const a = await getAgreementFor(q, p, args.agreementId, { forUpdate: true });        // tenant check
    const link = (await q.query<any>('SELECT * FROM incident_agreements WHERE incident_id=$1 AND agreement_id=$2', [args.incidentId, a.id])).rows[0];
    if (!link) throw new HttpError(404, 'incident not found for this agreement');
    const inc = (await q.query<any>('SELECT * FROM incidents WHERE id=$1', [args.incidentId])).rows[0];
    if (['CONFIRMED_COVERED_DEFECT', 'NOT_COVERED'].includes(link.review_status)) throw new HttpError(409, 'incident already adjudicated for this agreement');
    const { terms } = await effectiveTerms(q, a.id);
    if (!designatedIds(terms.reviewers).includes(p.userId)) throw new HttpError(403, 'you are not a designated reviewer for this agreement');
    const active = await q.query<any>(`SELECT user_id FROM memberships WHERE user_id = ANY($1::text[]) AND revoked_at IS NULL AND role IN ('tech_lead','reviewer')`, [designatedIds(terms.reviewers)]);
    if (!active.rows.some((r: any) => r.user_id === p.userId)) throw new HttpError(403, 'your reviewer membership is not active');
    // Seats are settled BEFORE the vote is accepted, so a late primary cannot slip in after the hand-off deadline.
    const handed = await applyHandoffs(q, a, inc, terms.reviewers, p.userId);
    const seats = primaryIds(withHandoffs(terms.reviewers, handed));
    if (!seats.includes(p.userId)) {
      if (handed.has(p.userId)) throw new HttpError(403, 'the decision for your seat was handed to your backup reviewer after the deadline; you can no longer vote on this incident');
      throw new HttpError(403, 'you are a backup reviewer: you can decide only after the primary reviewer misses the deadline');
    }
    const dup = await q.query('SELECT 1 FROM review_decisions WHERE incident_id=$1 AND agreement_id=$2 AND reviewer_user_id=$3', [args.incidentId, a.id, p.userId]);
    if (dup.rows[0]) throw new HttpError(409, 'you have already submitted a decision for this incident');
    await q.query('INSERT INTO review_decisions(id,incident_id,agreement_id,reviewer_user_id,outcome,note) VALUES ($1,$2,$3,$4,$5,$6)', [newId('rev'), args.incidentId, a.id, p.userId, args.outcome, args.note?.slice(0, 2000) ?? null]);
    await audit(q, p.userId, 'REVIEW_DECISION_SUBMITTED', 'incident', args.incidentId, a.id, { outcome: args.outcome });
    return reevaluateReview(q, a, inc, p.userId);
  });
}

/** Recompute quorum from stored decisions + current memberships (e.g. after a reviewer is removed) and apply the result. */
export async function reevaluateReview(q: Queryable, a: any, inc: any, actor: string) {
  // V2: leads may vote while the incident is still open; the decision is recorded (append-only) and APPLIED to days once the fix is deployed.
  if (inc.status !== 'RESOLVED') { await audit(q, actor, 'REVIEW_RECORDED_INCIDENT_OPEN', 'incident', inc.id, a.id, {}); return { status: 'PENDING' as const, required: 0, valid_signatures: 0, reason: 'decision recorded; days are settled when the fix is deployed' }; }
  const { terms } = await effectiveTerms(q, a.id);
  const handed = await applyHandoffs(q, a, inc, terms.reviewers, actor);
  const decisions = (await q.query<Decision>('SELECT reviewer_user_id, outcome FROM review_decisions WHERE incident_id=$1 AND agreement_id=$2', [inc.id, a.id])).rows;
  const act = await q.query<any>(`SELECT user_id FROM memberships WHERE user_id = ANY($1::text[]) AND revoked_at IS NULL AND role IN ('tech_lead','reviewer')`, [designatedIds(terms.reviewers)]);
  const now = agreementNow(a);
  const escalated = !!inc.resolved_at && now.getTime() >= new Date(inc.resolved_at).getTime() + ESCALATION_DAYS * 86400_000;
  const res = resolveReview(withHandoffs(terms.reviewers, handed), decisions, new Set(act.rows.map((r: any) => r.user_id)), { escalated });
  const days = (await q.query<any>(`SELECT * FROM contract_days WHERE agreement_id=$1 ORDER BY day_index`, [a.id])).rows
    .filter((d: any) => overlaps(new Date(d.window_start), new Date(d.window_end), new Date(inc.started_at), new Date(inc.resolved_at)));
  if (res.status === 'PENDING' || res.status === 'UNRESOLVED') {
    for (const d of days.filter((d: any) => d.state === 'INCIDENT_PAUSED')) await transition(q, d, 'UNDER_REVIEW', res.reason, actor);
    await q.query('UPDATE incident_agreements SET review_status=$3 WHERE incident_id=$1 AND agreement_id=$2', [inc.id, a.id, res.status === 'PENDING' ? 'PENDING_REVIEW' : 'UNRESOLVED']);
    await audit(q, actor, 'REVIEW_STATE', 'incident', inc.id, a.id, { ...res });
    return res;
  }
  await q.query('UPDATE incident_agreements SET review_status=$3, resolved_at=now() WHERE incident_id=$1 AND agreement_id=$2', [inc.id, a.id, res.status]);
  for (const d of days) {
    if (['INCIDENT_PAUSED', 'UNDER_REVIEW'].includes(d.state)) {
      if (res.status === 'CONFIRMED_COVERED_DEFECT') await transition(q, d, 'EXCLUDED_CONFIRMED_DEFECT', `covered defect confirmed (${inc.ref}); day permanently excluded from the fee`, actor, { incident_id: inc.id });
      else if (new Date(d.window_end) <= now) await finalizeAccrual(q, d, 'BILLABLE_AFTER_REVIEW', `incident ${inc.ref} adjudicated NOT_COVERED; day released to billable`, actor, now);
      else await transition(q, d, 'PENDING', 'released after review; day not yet closed', actor);
    } else if (res.status === 'CONFIRMED_COVERED_DEFECT' && ['METER_SUBMITTED', 'INVOICED', 'PAID'].includes(d.state)) {
      await creditDay(q, d, inc, actor);
    }
  }
  await audit(q, actor, 'REVIEW_RESOLVED', 'incident', inc.id, a.id, { ...res });
  await emit(q, 'DECISION_MADE', { key: `decision:${inc.id}:${a.id}`, agreementId: a.id, incidentId: inc.id, message: `${inc.ref}: reviewers decided ${res.status.replaceAll('_', ' ').toLowerCase()}.` });
  return res;
}

/**
 * Named backup reviewer. Once the incident is resolved, a primary who has no counted decision (none, or their membership was revoked)
 * by HANDOFF_BUSINESS_DAYS UTC business days later hands their seat to the backup named in the signed terms. The hand-off is
 * append-only and audited; it never decides anything by itself (held days stay unbilled until the seats decide).
 * Legacy terms without backups return an empty set and keep their old behaviour. Returns the primaries that are handed off.
 */
export async function applyHandoffs(q: Queryable, a: any, inc: any, cfg: ReviewerConfig, actor: string): Promise<Set<string>> {
  const existing = new Set((await q.query<any>('SELECT primary_user_id FROM reviewer_handoffs WHERE incident_id=$1 AND agreement_id=$2', [inc.id, a.id])).rows.map((r: any) => r.primary_user_id as string));
  const backups = backupIds(cfg);
  if (inc.status !== 'RESOLVED' || !inc.resolved_at || !backups.some(Boolean)) return existing;
  const link = (await q.query<any>('SELECT review_status FROM incident_agreements WHERE incident_id=$1 AND agreement_id=$2', [inc.id, a.id])).rows[0];
  if (!link || ['CONFIRMED_COVERED_DEFECT', 'NOT_COVERED', 'UNRESOLVED'].includes(link.review_status)) return existing;
  const deadline = addUtcBusinessDays(new Date(inc.resolved_at), HANDOFF_BUSINESS_DAYS);
  if (agreementNow(a) < deadline) return existing;
  const primaries = primaryIds(cfg);
  const counted = new Set((await q.query<any>(`SELECT d.reviewer_user_id FROM review_decisions d JOIN memberships m ON m.user_id=d.reviewer_user_id AND m.revoked_at IS NULL AND m.role IN ('tech_lead','reviewer')
    WHERE d.incident_id=$1 AND d.agreement_id=$2 AND d.reviewer_user_id = ANY($3::text[])`, [inc.id, a.id, primaries])).rows.map((r: any) => r.reviewer_user_id as string));
  for (const [i, primary] of primaries.entries()) {
    const backup = backups[i];
    if (!backup || existing.has(primary) || counted.has(primary)) continue;
    const ins = await q.query('INSERT INTO reviewer_handoffs(id,incident_id,agreement_id,primary_user_id,backup_user_id,deadline) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id', [newId('rho'), inc.id, a.id, primary, backup, deadline]);
    existing.add(primary);
    if (!ins.rows[0]) continue; // a concurrent evaluation already recorded it
    await audit(q, actor, 'REVIEWER_HANDOFF', 'incident', inc.id, a.id, { from_user_id: primary, to_user_id: backup, deadline: deadline.toISOString(), business_days: HANDOFF_BUSINESS_DAYS });
    const names = (await q.query<any>('SELECT id,name FROM users WHERE id = ANY($1::text[])', [[primary, backup]])).rows;
    const nm = (id: string) => names.find((u: any) => u.id === id)?.name ?? id;
    await emit(q, 'REVIEWER_HANDOFF', { key: `handoff:${inc.id}:${a.id}:${primary}`, agreementId: a.id, incidentId: inc.id,
      message: `${inc.ref}: ${nm(primary)} did not decide within ${HANDOFF_BUSINESS_DAYS} business days; the decision moved to backup reviewer ${nm(backup)}. Affected days stay unbilled.` });
  }
  return existing;
}

/**
 * Time-based escalation has no event of its own, so it is evaluated lazily whenever the agreement/incident is read or closed:
 * any resolved incident still PENDING_REVIEW is re-evaluated (and settles if the 7-day deadline has passed with one signature).
 */
export async function escalateStaleReviews(db: Db, agreementId: string) {
  const stale = (await db.query<any>(`SELECT ia.incident_id FROM incident_agreements ia JOIN incidents i ON i.id=ia.incident_id WHERE ia.agreement_id=$1 AND ia.review_status='PENDING_REVIEW' AND i.status='RESOLVED'`, [agreementId])).rows;
  if (!stale.length) return 0;
  return db.tx(async (q) => {
    const a = (await q.query<any>('SELECT * FROM agreements WHERE id=$1 FOR UPDATE', [agreementId])).rows[0];
    let settled = 0;
    for (const r of stale) {
      const inc = (await q.query<any>('SELECT * FROM incidents WHERE id=$1', [r.incident_id])).rows[0];
      const res = await reevaluateReview(q, a, inc, 'system:escalation');
      if (res.status !== 'PENDING' && res.status !== 'UNRESOLVED') settled++;
    }
    return settled;
  });
}

/** Already-sent/invoiced day later found defective: append a CREDIT ledger entry + outbox correction. History is never rewritten. */
async function creditDay(q: Queryable, day: any, inc: any, actor: string) {
  const prevState = day.state;
  const led = (await q.query<any>(`SELECT * FROM billing_ledger WHERE contract_day_id=$1 AND entry_type='ACCRUAL' ORDER BY generation DESC LIMIT 1`, [day.id])).rows[0];
  if (!(await transition(q, day, 'CREDITED', `covered defect ${inc.ref} confirmed after the day was ${prevState}; credit required`, actor, { incident_id: inc.id }))) return;
  const lid = newId('led');
  await q.query('INSERT INTO billing_ledger(id,agreement_id,contract_day_id,entry_type,generation,amount_cents,idempotency_key,earned_for_day) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [lid, day.agreement_id, day.id, 'CREDIT', led.generation, led.amount_cents, `credit:${day.id}:g${led.generation}`, day.window_start]);
  const kind = prevState === 'METER_SUBMITTED' ? 'METER_ADJUSTMENT' : 'CREDIT_NOTE';
  await q.query('INSERT INTO transactional_outbox(id,kind,ledger_id,agreement_id,payload) VALUES ($1,$2,$3,$4,$5)', [newId('obx'), kind, lid, day.agreement_id, JSON.stringify({ day_id: day.id, amount_cents: led.amount_cents, original_ledger_id: led.id, original_state: prevState })]);
  await audit(q, actor, 'LEDGER_CREDIT', 'billing_ledger', lid, day.agreement_id, { amount_cents: led.amount_cents, via: kind });
}

/** Called when a reviewer's membership is revoked: their signatures stop counting and quorum is recomputed. */
export async function revokeMembership(db: Db, actor: string, userId: string, orgId: string) {
  return db.tx(async (q) => {
    await q.query('UPDATE memberships SET revoked_at=now() WHERE user_id=$1 AND org_id=$2 AND revoked_at IS NULL', [userId, orgId]);
    await audit(q, actor, 'MEMBERSHIP_REVOKED', 'user', userId, null, { org_id: orgId });
    const rows = (await q.query<any>(`SELECT DISTINCT d.incident_id, d.agreement_id FROM review_decisions d JOIN incident_agreements ia USING (incident_id, agreement_id) WHERE d.reviewer_user_id=$1 AND ia.review_status IN ('PENDING_REVIEW','UNRESOLVED')`, [userId])).rows;
    for (const r of rows) {
      const a = (await q.query<any>('SELECT * FROM agreements WHERE id=$1 FOR UPDATE', [r.agreement_id])).rows[0];
      const inc = (await q.query<any>('SELECT * FROM incidents WHERE id=$1', [r.incident_id])).rows[0];
      await reevaluateReview(q, a, inc, actor);
    }
  });
}
