import type { Db, Queryable } from '../db/db.js';
import { audit, effectiveTerms, newId } from './common.js';
import { canTransition, type DayState } from '../domain/states.js';
import { evaluateDay, changeLiveThroughout, type Observation, type DeploymentEvent } from '../domain/health.js';
import { overlaps } from '../domain/pricing.js';

const HOUR = 3600_000;

/** Single choke point for day state changes: validates the state machine, is optimistic-concurrency safe, and audits. */
export async function transition(q: Queryable, day: any, to: DayState, reason: string, actor: string, extra: Record<string, unknown> = {}, health?: string): Promise<boolean> {
  if (!canTransition(day.state, to)) throw new Error(`illegal transition ${day.state} -> ${to}`);
  const r = await q.query('UPDATE contract_days SET state=$3, state_reason=$4, health=COALESCE($5,health), updated_at=now() WHERE id=$1 AND state=$2 RETURNING id', [day.id, day.state, to, reason, health ?? null]);
  if (!r.rows[0]) return false; // lost a race to a concurrent worker; do nothing
  await audit(q, actor, 'DAY_TRANSITION', 'contract_day', day.id, day.agreement_id, { day_index: day.day_index, from: day.state, to, reason, ...extra });
  day.state = to;
  return true;
}

/** Atomically: ledger ACCRUAL + transactional outbox item + state change. Idempotent per (day, generation). */
export async function finalizeAccrual(q: Queryable, day: any, to: 'BILLABLE' | 'BILLABLE_AFTER_REVIEW', reason: string, actor: string, now: Date) {
  const gen = ((await q.query<any>(`SELECT COALESCE(max(generation),0)::int g FROM billing_ledger WHERE contract_day_id=$1 AND entry_type='ACCRUAL'`, [day.id])).rows[0].g as number) + 1;
  if (!(await transition(q, day, to, reason, actor))) return false;
  const ledgerId = newId('led');
  const key = `accrual:${day.id}:g${gen}`;
  const ins = await q.query('INSERT INTO billing_ledger(id,agreement_id,contract_day_id,entry_type,generation,amount_cents,idempotency_key,earned_for_day) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id', [ledgerId, day.agreement_id, day.id, 'ACCRUAL', gen, day.amount_cents, key, day.window_start]);
  if (!ins.rows[0]) return false;
  await q.query('INSERT INTO transactional_outbox(id,kind,ledger_id,agreement_id,payload) VALUES ($1,$2,$3,$4,$5)', [newId('obx'), 'METER_EVENT', ledgerId, day.agreement_id, JSON.stringify({ identifier: gen === 1 ? `vested_${day.agreement_id}_${day.day_index}` : `vested_${day.agreement_id}_${day.day_index}_g${gen}`, value: day.amount_cents, earned_for_day: new Date(day.window_start).toISOString(), day_index: day.day_index })]);
  await audit(q, actor, 'LEDGER_ACCRUAL', 'billing_ledger', ledgerId, day.agreement_id, { day_index: day.day_index, amount_cents: day.amount_cents, generation: gen, at: now.toISOString() });
  return true;
}

/** Pull back an earned-but-unsent accrual when a late incident lands: REVERSAL entry + cancel outbox. Returns false if already sent. */
async function reverseUnsent(q: Queryable, day: any, actor: string) {
  const led = (await q.query<any>(`SELECT l.* FROM billing_ledger l WHERE l.contract_day_id=$1 AND l.entry_type='ACCRUAL' ORDER BY generation DESC LIMIT 1`, [day.id])).rows[0];
  const ob = (await q.query<any>('SELECT * FROM transactional_outbox WHERE ledger_id=$1 FOR UPDATE', [led.id])).rows[0];
  if (!ob || !['PENDING', 'BLOCKED'].includes(ob.status)) return false; // SENDING/SENT handled via credit workflow
  await q.query(`UPDATE transactional_outbox SET status='CANCELLED', updated_at=now() WHERE id=$1`, [ob.id]);
  await q.query('INSERT INTO billing_ledger(id,agreement_id,contract_day_id,entry_type,generation,amount_cents,idempotency_key,earned_for_day) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [newId('led'), day.agreement_id, day.id, 'REVERSAL', led.generation, led.amount_cents, `reversal:${day.id}:g${led.generation}`, day.window_start]);
  return true;
}

/** Days overlapped by incidents (per the agreement's rule) that are not yet adjudicated or confirmed move to INCIDENT_PAUSED. */
export async function syncIncidentPauses(q: Queryable, agreementId: string, actor: string, asOf: Date) {
  const incs = (await q.query<any>(`SELECT i.*, ia.review_status FROM incidents i JOIN incident_agreements ia ON ia.incident_id=i.id WHERE ia.agreement_id=$1 AND ia.review_status IN ('PENDING_REVIEW','UNRESOLVED')`, [agreementId])).rows;
  if (!incs.length) return;
  const days = (await q.query<any>(`SELECT * FROM contract_days WHERE agreement_id=$1 AND state IN ('PENDING','PROVISIONALLY_HEALTHY','BILLABLE') ORDER BY day_index`, [agreementId])).rows;
  for (const d of days) {
    const hit = incs.find((i) => overlaps(new Date(d.window_start), new Date(d.window_end), new Date(i.started_at), i.resolved_at ? new Date(i.resolved_at) : new Date(8.64e15)));
    if (!hit) continue;
    if (d.state === 'BILLABLE' && !(await reverseUnsent(q, d, actor))) continue;
    await transition(q, d, 'INCIDENT_PAUSED', `incident ${hit.ref} affects this day; billing paused for this change only`, actor, { incident_id: hit.id });
  }
}

export async function runAccrual(db: Db, agreementId: string, asOf: Date, actor = 'system') {
  return db.tx(async (q) => {
    const a = (await q.query<any>('SELECT * FROM agreements WHERE id=$1 FOR UPDATE', [agreementId])).rows[0];
    if (!a || a.status !== 'ACTIVE' && a.status !== 'COMPLETED') return { finalized: 0 };
    const { terms } = await effectiveTerms(q, a.id);
    await syncIncidentPauses(q, a.id, actor, asOf);
    const deployments = (await q.query<any>('SELECT * FROM deployments WHERE repo_id=$1', [a.repo_id])).rows.map((d): DeploymentEvent => ({ ...d, deployed_at: new Date(d.deployed_at) }));
    const days = (await q.query<any>(`SELECT * FROM contract_days WHERE agreement_id=$1 AND state IN ('PENDING','PROVISIONALLY_HEALTHY') ORDER BY day_index`, [a.id])).rows;
    let finalized = 0;
    for (const d of days) {
      const ws = new Date(d.window_start), we = new Date(d.window_end);
      if (we.getTime() > asOf.getTime()) continue; // day not closed: never accrue early
      const obs = (await q.query<any>('SELECT * FROM health_observations WHERE repo_id=$1 AND observed_at >= $2 AND observed_at < $3', [a.repo_id, ws, we])).rows.map((o): Observation => ({ ...o, observed_at: new Date(o.observed_at), error_rate: o.error_rate === null ? null : Number(o.error_rate) }));
      const { health, reasons } = evaluateDay(terms.health_criteria, obs, changeLiveThroughout(deployments, a.change_id, ws, we));
      if (health !== 'HEALTHY') {
        if (d.state === 'PROVISIONALLY_HEALTHY') await transition(q, d, 'PENDING', `re-evaluated ${health}: ${reasons.join('; ')}`, actor, {}, health);
        else await q.query('UPDATE contract_days SET health=$2, state_reason=$3, updated_at=now() WHERE id=$1', [d.id, health, `${health}: ${reasons.join('; ')} (not billable)`]);
        continue;
      }
      const graceOver = asOf.getTime() >= we.getTime() + terms.health_criteria.grace_hours * HOUR;
      if (d.state === 'PENDING') { await transition(q, d, 'PROVISIONALLY_HEALTHY', 'healthy; waiting out telemetry/incident-reporting grace window', actor, {}, 'HEALTHY'); }
      if (graceOver) { if (await finalizeAccrual(q, d, 'BILLABLE', 'healthy day, grace window elapsed, no qualifying incident', actor, asOf)) finalized++; }
    }
    const last = (await q.query<any>('SELECT window_end FROM contract_days WHERE agreement_id=$1 AND day_index=30', [a.id])).rows[0];
    if (a.status === 'ACTIVE' && last && asOf.getTime() >= new Date(last.window_end).getTime() + terms.health_criteria.grace_hours * HOUR) {
      await q.query(`UPDATE agreements SET status='COMPLETED' WHERE id=$1`, [a.id]);
      await audit(q, actor, 'AGREEMENT_PERIOD_ENDED', 'agreement', a.id, a.id, {});
    }
    return { finalized };
  });
}

export async function agreementTotals(q: Queryable, agreementId: string) {
  const r = (await q.query<any>(`SELECT
    COALESCE(SUM(CASE WHEN entry_type='ACCRUAL' THEN amount_cents ELSE -amount_cents END),0)::int AS earned FROM billing_ledger WHERE agreement_id=$1`, [agreementId])).rows[0];
  const s = (await q.query<any>(`SELECT state, count(*)::int n, COALESCE(sum(amount_cents),0)::int cents FROM contract_days WHERE agreement_id=$1 GROUP BY state`, [agreementId])).rows;
  const by: Record<string, { n: number; cents: number }> = {};
  for (const x of s) by[x.state] = { n: x.n, cents: x.cents };
  const sum = (...st: string[]) => st.reduce((t, k) => t + (by[k]?.cents ?? 0), 0);
  const cnt = (...st: string[]) => st.reduce((t, k) => t + (by[k]?.n ?? 0), 0);
  return {
    earned_cents: r.earned,
    paused_cents: sum('INCIDENT_PAUSED', 'UNDER_REVIEW'),
    excluded_cents: sum('EXCLUDED_CONFIRMED_DEFECT'),
    healthy_days: cnt('PROVISIONALLY_HEALTHY', 'BILLABLE', 'BILLABLE_AFTER_REVIEW', 'METER_SUBMITTED', 'INVOICED', 'PAID'),
    paused_days: cnt('INCIDENT_PAUSED', 'UNDER_REVIEW'),
    excluded_days: cnt('EXCLUDED_CONFIRMED_DEFECT'),
    by_state: by,
  };
}
