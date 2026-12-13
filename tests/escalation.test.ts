import { describe, it, expect, beforeEach } from 'vitest';
import { ctx, Ctx, IDS, P, activeAgreement, day, incidentId } from './helpers.js';
import { demoAdvance, demoFixDeployed } from '../src/services/demo.js';
import { submitReview, escalateStaleReviews } from '../src/services/reviews.js';

let c: Ctx; let aid: string; let inc: string;
const reviewStatus = async () => (await c.db.query<any>('SELECT review_status FROM incident_agreements WHERE incident_id=$1 AND agreement_id=$2', [inc, aid])).rows[0].review_status;
const setNow = (d: Date) => c.db.query('UPDATE agreements SET sim_now=$2 WHERE id=$1', [aid, d]);
const resolvedAt = async () => new Date((await c.db.query<any>('SELECT resolved_at FROM incidents WHERE id=$1', [inc])).rows[0].resolved_at);

beforeEach(async () => {
  c = await ctx(); const a = await activeAgreement(c); aid = a.id;
  await demoAdvance(c.db, aid, 11); inc = await incidentId(c);
  await demoFixDeployed(c.db, aid);
});

describe('7-day escalation of coverage votes', () => {
  it('one lead votes, the other is silent: pending before 7 days, decided by the single vote after', async () => {
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: aid, outcome: 'CONFIRMED_COVERED_DEFECT' });
    expect(await reviewStatus()).toBe('PENDING_REVIEW');

    const r = await resolvedAt();
    await setNow(new Date(r.getTime() + 6 * 86400_000));
    expect(await escalateStaleReviews(c.db, aid)).toBe(0);
    expect(await reviewStatus()).toBe('PENDING_REVIEW');

    await setNow(new Date(r.getTime() + 7 * 86400_000 + 60_000));
    expect(await escalateStaleReviews(c.db, aid)).toBe(1);
    expect(await reviewStatus()).toBe('CONFIRMED_COVERED_DEFECT');
    const excluded = (await day(c, aid)).filter((d: any) => d.state === 'EXCLUDED_CONFIRMED_DEFECT');
    expect(excluded.length).toBeGreaterThan(0);
    const audit = (await c.db.query<any>(`SELECT 1 FROM audit_log WHERE action='REVIEW_RESOLVED' AND actor='system:escalation'`)).rows;
    expect(audit.length).toBe(1);
  });

  it('a genuine disagreement is never escalated', async () => {
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: aid, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: aid, outcome: 'NOT_COVERED' });
    expect(await reviewStatus()).toBe('UNRESOLVED');
    await setNow(new Date((await resolvedAt()).getTime() + 30 * 86400_000));
    expect(await escalateStaleReviews(c.db, aid)).toBe(0);
    expect(await reviewStatus()).toBe('UNRESOLVED');
  });

  it('with no votes at all nothing is decided, however long it waits', async () => {
    await setNow(new Date((await resolvedAt()).getTime() + 30 * 86400_000));
    expect(await escalateStaleReviews(c.db, aid)).toBe(0);
    expect(await reviewStatus()).toBe('PENDING_REVIEW');
  });
});
