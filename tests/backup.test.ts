import { describe, it, expect, beforeEach } from 'vitest';
import { ctx, Ctx, IDS, DEMO_TERMS, P, propose, authorize, activeAgreement, day, incidentId, ledgerNet } from './helpers.js';
import { demoAdvance, demoDeploy, demoFixDeployed } from '../src/services/demo.js';
import { submitReview, escalateStaleReviews, revokeMembership } from '../src/services/reviews.js';
import { createAgreement, amendAgreement, acceptAgreement } from '../src/services/agreements.js';
import { addUtcBusinessDays, HANDOFF_BUSINESS_DAYS } from '../src/domain/adjudication.js';

let c: Ctx; let aid: string; let inc: string;
const reviewStatus = async () => (await c.db.query<any>('SELECT review_status FROM incident_agreements WHERE incident_id=$1 AND agreement_id=$2', [inc, aid])).rows[0].review_status;
const setNow = (d: Date) => c.db.query('UPDATE agreements SET sim_now=$2 WHERE id=$1', [aid, d]);
const deadline = async () => addUtcBusinessDays(new Date((await c.db.query<any>('SELECT resolved_at FROM incidents WHERE id=$1', [inc])).rows[0].resolved_at), HANDOFF_BUSINESS_DAYS);
const handoffs = async () => (await c.db.query<any>('SELECT primary_user_id, backup_user_id FROM reviewer_handoffs WHERE incident_id=$1 AND agreement_id=$2', [inc, aid])).rows;
const vote = async (who: string, outcome: 'CONFIRMED_COVERED_DEFECT' | 'NOT_COVERED') => submitReview(c.db, await P(c, who), { incidentId: inc, agreementId: aid, outcome });
const heldDays = async () => (await day(c, aid)).filter((d: any) => d.state === 'UNDER_REVIEW').length;

describe('UTC business-day deadline', () => {
  it('skips weekends and keeps the time of day', () => {
    expect(addUtcBusinessDays(new Date('2026-12-11T10:00:00Z'), 3).toISOString()).toBe('2026-12-16T10:00:00.000Z'); // Fri -> Wed
    expect(addUtcBusinessDays(new Date('2026-12-07T10:00:00Z'), 3).toISOString()).toBe('2026-12-10T10:00:00.000Z'); // Mon -> Thu
    expect(addUtcBusinessDays(new Date('2026-12-12T10:00:00Z'), 3).toISOString()).toBe('2026-12-16T10:00:00.000Z'); // Sat -> Wed
  });
});

describe('named backup reviewer', () => {
  beforeEach(async () => {
    c = await ctx(); aid = (await activeAgreement(c)).id;
    await demoAdvance(c.db, aid, 11); inc = await incidentId(c);
    await demoFixDeployed(c.db, aid);
  });

  it('hands the silent primary seat to the backup at the deadline, once, audited, with days still held', async () => {
    await vote(IDS.grace, 'CONFIRMED_COVERED_DEFECT');
    const net = await ledgerNet(c, aid); const held = await heldDays();
    expect(held).toBeGreaterThan(0);
    await setNow(new Date((await deadline()).getTime() - 60_000));
    await escalateStaleReviews(c.db, aid);
    expect(await handoffs()).toEqual([]);

    await setNow(await deadline());
    await escalateStaleReviews(c.db, aid); await escalateStaleReviews(c.db, aid);
    expect(await handoffs()).toEqual([{ primary_user_id: IDS.marcus, backup_user_id: IDS.lena }]);
    expect((await c.db.query<any>(`SELECT count(*)::int n FROM audit_log WHERE action='REVIEWER_HANDOFF' AND agreement_id=$1`, [aid])).rows[0].n).toBe(1);
    expect((await c.db.query<any>(`SELECT count(*)::int n FROM notifications WHERE kind='REVIEWER_HANDOFF' AND agreement_id=$1`, [aid])).rows[0].n).toBe(2);
    // No auto-decision: the hand-off alone settles nothing and bills nothing.
    expect(await reviewStatus()).toBe('PENDING_REVIEW');
    expect(await heldDays()).toBe(held);
    expect(await ledgerNet(c, aid)).toBe(net);
  });

  it('rejects the primary after the hand-off, even when the vote itself is the first thing to notice the deadline', async () => {
    await vote(IDS.grace, 'CONFIRMED_COVERED_DEFECT');
    await setNow(new Date((await deadline()).getTime() + 1000));
    await expect(vote(IDS.marcus, 'NOT_COVERED')).rejects.toThrow(/handed to your backup/);
    expect(await handoffs()).toEqual([{ primary_user_id: IDS.marcus, backup_user_id: IDS.lena }]);
    expect(await reviewStatus()).toBe('PENDING_REVIEW');
  });

  it('a backup cannot vote before the hand-off', async () => {
    await expect(vote(IDS.lena, 'NOT_COVERED')).rejects.toThrow(/only after the primary/);
  });

  it('backup decides covered: days are excluded', async () => {
    await vote(IDS.grace, 'CONFIRMED_COVERED_DEFECT');
    await setNow(await deadline());
    await vote(IDS.lena, 'CONFIRMED_COVERED_DEFECT');
    expect(await reviewStatus()).toBe('CONFIRMED_COVERED_DEFECT');
    expect((await day(c, aid)).filter((d: any) => d.state === 'EXCLUDED_CONFIRMED_DEFECT').length).toBeGreaterThan(0);
    expect(await heldDays()).toBe(0);
  });

  it('backup decides not covered: days are released', async () => {
    await vote(IDS.grace, 'NOT_COVERED');
    await setNow(await deadline());
    await vote(IDS.lena, 'NOT_COVERED');
    expect(await reviewStatus()).toBe('NOT_COVERED');
    expect((await day(c, aid)).filter((d: any) => d.state === 'EXCLUDED_CONFIRMED_DEFECT').length).toBe(0);
    expect(await heldDays()).toBe(0);
  });

  it('both primaries silent: both seats move, and both backups must agree', async () => {
    await setNow(await deadline());
    await escalateStaleReviews(c.db, aid);
    expect((await handoffs()).length).toBe(2);
    await vote(IDS.kofi, 'NOT_COVERED');
    expect(await reviewStatus()).toBe('PENDING_REVIEW');
    await vote(IDS.lena, 'NOT_COVERED');
    expect(await reviewStatus()).toBe('NOT_COVERED');
  });

  it('revoked backup: cannot vote, nothing is decided, days stay held', async () => {
    await vote(IDS.grace, 'CONFIRMED_COVERED_DEFECT');
    await setNow(await deadline());
    await escalateStaleReviews(c.db, aid);
    await revokeMembership(c.db, IDS.priya, IDS.lena, IDS.client);
    await expect(vote(IDS.lena, 'CONFIRMED_COVERED_DEFECT')).rejects.toThrow(/not active/);
    expect(await reviewStatus()).toBe('PENDING_REVIEW');
    expect(await heldDays()).toBeGreaterThan(0);
  });

  it('revoked primary: their vote stops counting and their seat moves to the backup at the deadline', async () => {
    await vote(IDS.grace, 'CONFIRMED_COVERED_DEFECT');
    await revokeMembership(c.db, IDS.ada, IDS.grace, IDS.agency);
    await setNow(await deadline());
    await escalateStaleReviews(c.db, aid);
    expect((await handoffs()).map((h: any) => h.primary_user_id).sort()).toEqual([IDS.grace, IDS.marcus].sort());
    await vote(IDS.kofi, 'CONFIRMED_COVERED_DEFECT');
    await vote(IDS.lena, 'CONFIRMED_COVERED_DEFECT');
    expect(await reviewStatus()).toBe('CONFIRMED_COVERED_DEFECT');
  });
});

describe('backup reviewer at signing', () => {
  beforeEach(async () => { c = await ctx(); });

  it('a new agreement without a backup is refused', async () => {
    await expect(createAgreement(c.db, await P(c, IDS.ada), { ...DEMO_TERMS(), reviewers: { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [IDS.grace, IDS.marcus] } })).rejects.toThrow(/backup reviewer is required/);
    await expect(createAgreement(c.db, await P(c, IDS.ada), { ...DEMO_TERMS(), reviewers: { mode: 'NAMED_REVIEWER', reviewer_user_id: IDS.ines } })).rejects.toThrow(/backup reviewer is required/);
  });

  it('a backup must be a technical lead of the same party, and different from every other reviewer', async () => {
    await expect(createAgreement(c.db, await P(c, IDS.ada), { ...DEMO_TERMS(), reviewers: { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [IDS.grace, IDS.marcus], backup_user_ids: [IDS.lena, IDS.kofi] } })).rejects.toThrow(/same party/);
    await expect(createAgreement(c.db, await P(c, IDS.ada), { ...DEMO_TERMS(), reviewers: { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [IDS.grace, IDS.marcus], backup_user_ids: [IDS.grace, IDS.lena] } })).rejects.toThrow(/different person/);
  });

  it('a backup revoked before the production deployment blocks activation (audited)', async () => {
    const id = await propose(c); await authorize(c, id);
    await revokeMembership(c.db, IDS.ada, IDS.kofi, IDS.agency);
    await demoDeploy(c.db, id);
    expect((await c.db.query<any>('SELECT status FROM agreements WHERE id=$1', [id])).rows[0].status).toBe('ACCEPTED');
    expect((await c.db.query<any>(`SELECT count(*)::int n FROM audit_log WHERE action='ACTIVATION_BLOCKED_REVIEWERS' AND agreement_id=$1`, [id])).rows[0].n).toBe(1);
  });

  it('named independent reviewer with a backup works end to end', async () => {
    const id = await propose(c, { pr_ref: 'PR-NB', reviewers: { mode: 'NAMED_REVIEWER', reviewer_user_id: IDS.ines, backup_reviewer_user_id: IDS.ravi } });
    aid = id; await authorize(c, id); await demoDeploy(c.db, id);
    await demoAdvance(c.db, id, 11); inc = await incidentId(c); await demoFixDeployed(c.db, id);
    await setNow(await deadline());
    await expect(vote(IDS.ines, 'NOT_COVERED')).rejects.toThrow(/handed to your backup/);
    await vote(IDS.ravi, 'NOT_COVERED');
    expect(await reviewStatus()).toBe('NOT_COVERED');
  });

  it('legacy terms without a backup keep the old behaviour: they activate and never hand off', async () => {
    const id = await propose(c, {}, false); aid = id;
    // Simulate an agreement signed before backups existed.
    await c.db.query('UPDATE agreements SET requires_backup_reviewer=false WHERE id=$1', [id]);
    await amendAgreement(c.db, await P(c, IDS.ada), id, { ...DEMO_TERMS(), reviewers: { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [IDS.grace, IDS.marcus] } });
    await acceptAgreement(c.db, await P(c, IDS.ada), id, 2); await acceptAgreement(c.db, await P(c, IDS.priya), id, 2);
    await authorize(c, id); await demoDeploy(c.db, id);
    expect((await c.db.query<any>('SELECT status FROM agreements WHERE id=$1', [id])).rows[0].status).toBe('ACTIVE');
    await demoAdvance(c.db, id, 11); inc = await incidentId(c); await demoFixDeployed(c.db, id);
    await vote(IDS.grace, 'CONFIRMED_COVERED_DEFECT');
    await setNow(new Date((await deadline()).getTime() + 86400_000));
    await escalateStaleReviews(c.db, id);
    expect(await handoffs()).toEqual([]);
    expect(await reviewStatus()).toBe('PENDING_REVIEW');
    await vote(IDS.marcus, 'CONFIRMED_COVERED_DEFECT');
    expect(await reviewStatus()).toBe('CONFIRMED_COVERED_DEFECT');
  });
});
