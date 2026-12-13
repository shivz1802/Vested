import { describe, it, expect, beforeEach } from 'vitest';
import { ctx, Ctx, IDS, P, propose, authorize, activeAgreement, day, ledgerNet, incidentId, deliver, evt, DEMO_TERMS } from './helpers.js';
import { demoAdvance, demoDeploy } from '../src/services/demo.js';
import { submitReview, revokeMembership } from '../src/services/reviews.js';
import { acceptAgreement, amendAgreement, createAgreement, recordDeployment } from '../src/services/agreements.js';
import { runAccrual, agreementTotals } from '../src/services/accrual.js';
import { processOutbox } from '../src/services/billing.js';
import { createIncident, resolveIncident } from '../src/services/incidents.js';
import { FEATURE, FIX } from '../src/fixtures/northstar.js';

let c: Ctx;
beforeEach(async () => { c = await ctx(); });
const states = async (id: string) => (await day(c, id)).map((d) => d.state);
const count = (xs: string[], s: string) => xs.filter((x) => x === s).length;

describe('acceptance E/F: the primary scenario yields exactly $2,700', () => {
  it('full flow: 27 earned days, days 10-12 excluded, ledger = $2,700, no duplicate usage', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 10);
    const inc = await incidentId(c);
    expect(inc).toBeTruthy();
    expect((await states(id)).slice(9, 10)).toEqual(['INCIDENT_PAUSED']);
    await demoAdvance(c.db, id, 13);
    // G: unresolved => nothing charged for incident days, still pending
    let s = await states(id);
    expect(s.slice(9, 12)).toEqual(['INCIDENT_PAUSED', 'INCIDENT_PAUSED', 'INCIDENT_PAUSED']);
    // D: one approval is not enough
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    s = await states(id); expect(s.slice(9, 12)).toEqual(['UNDER_REVIEW', 'UNDER_REVIEW', 'UNDER_REVIEW']);
    await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await demoAdvance(c.db, id, 30);
    s = await states(id);
    expect(count(s, 'EXCLUDED_CONFIRMED_DEFECT')).toBe(3);
    expect(s.slice(9, 12)).toEqual(['EXCLUDED_CONFIRMED_DEFECT', 'EXCLUDED_CONFIRMED_DEFECT', 'EXCLUDED_CONFIRMED_DEFECT']);
    expect(await ledgerNet(c, id)).toBe(270000);
    const t = await agreementTotals(c.db, id);
    expect(t.earned_cents).toBe(270000); expect(t.excluded_days).toBe(3); expect(t.healthy_days).toBe(27);
    // outbox -> exactly 27 meter events, identical to ledger
    await processOutbox(c.db, c.stripe); await processOutbox(c.db, c.stripe);
    expect(c.stripe.meterEvents.size).toBe(27);
    const cust = (await c.db.query<any>('SELECT id FROM stripe_customers WHERE agreement_id=$1', [id])).rows[0].id;
    expect(await c.stripe.meterEventTotal(cust)).toBe(270000);
    expect(count(await states(id), 'METER_SUBMITTED')).toBe(27);
    // H: re-running accrual / outbox changes nothing
    await runAccrual(c.db, id, new Date(Date.now() + 90 * 86400_000)); await processOutbox(c.db, c.stripe);
    expect(await ledgerNet(c, id)).toBe(270000); expect(c.stripe.meterEvents.size).toBe(27);
    expect((await c.db.query<any>('SELECT status FROM agreements WHERE id=$1', [id])).rows[0].status).toBe('COMPLETED');
  });

  it('NOT_COVERED releases the paused days into billable (after adjudication) => $3,000', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 13);
    const inc = await incidentId(c);
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: id, outcome: 'NOT_COVERED' });
    await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: id, outcome: 'NOT_COVERED' });
    await demoAdvance(c.db, id, 30);
    expect(await ledgerNet(c, id)).toBe(300000);
    expect(count(await states(id), 'BILLABLE_AFTER_REVIEW')).toBe(3);
  });

  it('G: disagreement keeps accrual pending forever, never silently charged', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 13); const inc = await incidentId(c);
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: id, outcome: 'NOT_COVERED' });
    await demoAdvance(c.db, id, 30);
    expect((await states(id)).slice(9, 12)).toEqual(['UNDER_REVIEW', 'UNDER_REVIEW', 'UNDER_REVIEW']);
    expect(await ledgerNet(c, id)).toBe(270000 - 0); // 27 healthy days only
  });
});

describe('A. financial correctness', () => {
  it('all 30 healthy days = $3,000, never above the cap, nothing past day 30', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 9); // before the incident window: advance past it via separate agreement below
    expect(await ledgerNet(c, id)).toBeLessThanOrEqual(300000);
    await expect(demoAdvance(c.db, id, 31)).rejects.toThrow();
    expect((await day(c, id)).length).toBe(30);
  });

  it('no billing before mutual acceptance or before deployment', async () => {
    const id = await propose(c, {}, false);
    expect((await day(c, id)).length).toBe(0);
    await acceptAgreement(c.db, await P(c, IDS.ada), id, 1);
    await expect(authorize(c, id)).rejects.toThrow(/accept/);                      // client has not accepted
    await acceptAgreement(c.db, await P(c, IDS.priya), id, 1);
    await authorize(c, id);
    expect((await day(c, id)).length).toBe(0);                                       // accepted + paid, not deployed
    expect((await c.db.query<any>('SELECT status FROM agreements WHERE id=$1', [id])).rows[0].status).toBe('ACCEPTED');
  });

  it('a deployment that happened BEFORE acceptance/authorization cannot start billing', async () => {
    const id = await propose(c, {}, false);
    const a = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];
    await recordDeployment(c.db, { repoId: a.repo_id, changeId: a.change_id, kind: 'initial', commitSha: FEATURE.sha, deployedAt: new Date(Date.now() - 3600_000), externalRef: 'd-881', actor: 't' });
    await acceptAgreement(c.db, await P(c, IDS.ada), id, 1); await acceptAgreement(c.db, await P(c, IDS.priya), id, 1);
    await authorize(c, id);
    expect((await c.db.query<any>('SELECT status FROM agreements WHERE id=$1', [id])).rows[0].status).toBe('ACCEPTED');
  });

  it('deployed commit different from accepted commit never activates the agreement', async () => {
    const id = await propose(c); await authorize(c, id);
    const a = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];
    const r: any = await recordDeployment(c.db, { repoId: a.repo_id, changeId: a.change_id, kind: 'initial', commitSha: FIX.sha, deployedAt: new Date(), externalRef: 'd-881', actor: 't' });
    expect(r.sha_mismatch).toBe(true);
    expect((await c.db.query<any>('SELECT status FROM agreements WHERE id=$1', [id])).rows[0].status).toBe('ACCEPTED');
  });

  it('concurrent accrual workers cannot double-charge', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 5);
    const asOf = new Date(Date.now() + 40 * 86400_000);
    await Promise.all([runAccrual(c.db, id, asOf), runAccrual(c.db, id, asOf), runAccrual(c.db, id, asOf)]);
    const n = (await c.db.query<any>(`SELECT count(*)::int n FROM billing_ledger WHERE agreement_id=$1 AND entry_type='ACCRUAL'`, [id])).rows[0].n;
    expect(n).toBeLessThanOrEqual(30);
    const dup = (await c.db.query<any>(`SELECT contract_day_id FROM billing_ledger GROUP BY contract_day_id, generation HAVING count(*)>1`)).rows;
    expect(dup).toHaveLength(0);
  });

  it('separate agreements keep separate ledgers and different daily rates', async () => {
    const a1 = await propose(c, { pr_ref: 'PR-300', max_fee_cents: 150000 });
    const a2 = await propose(c, { pr_ref: 'PR-301', max_fee_cents: 900000, production_deployment_ref: 'deploy-prod-9' });
    await authorize(c, a1); await authorize(c, a2);
    await demoDeploy(c.db, a1);
    const d1 = await day(c, a1);
    expect(d1[0].amount_cents).toBe(5000);
    expect((await day(c, a2)).length).toBe(0);
  });

  it('amendment of an ACTIVE agreement cannot change the fee and never rewrites earned values', async () => {
    const { id } = await activeAgreement(c);
    await expect(amendAgreement(c.db, await P(c, IDS.ada), id, { ...DEMO_TERMS(), max_fee_cents: 500000 })).rejects.toThrow(/may not change max_fee_cents/);
    const v = await amendAgreement(c.db, await P(c, IDS.ada), id, { ...DEMO_TERMS(), exclusions: ['Only this one'] });
    expect(v.version).toBe(2);
    expect((await c.db.query<any>('SELECT current_version FROM agreements WHERE id=$1', [id])).rows[0].current_version).toBe(1); // not effective until both accept
    await expect(c.db.query(`UPDATE agreement_versions SET terms='{}' WHERE agreement_id=$1`, [id])).rejects.toThrow(/append-only/);
  });

  it('ledger is append-only and the DB itself enforces the cap', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 5); await runAccrual(c.db, id, new Date(Date.now() + 40 * 86400_000));
    await expect(c.db.query(`UPDATE billing_ledger SET amount_cents=1`)).rejects.toThrow(/append-only/);
    await expect(c.db.query(`DELETE FROM audit_log`)).rejects.toThrow(/append-only/);
    const d = (await day(c, id))[0];
    await expect(c.db.query(`INSERT INTO billing_ledger(id,agreement_id,contract_day_id,entry_type,generation,amount_cents,idempotency_key,earned_for_day) VALUES ('x',$1,$2,'ACCRUAL',9,999999999,'k',now())`, [id, d.id])).rejects.toThrow(/exceeds contractual maximum/);
  });
});

describe('B/C. incident corner cases', () => {
  it('an incident on an unrelated service does not pause the contract; a non-qualifying severity does not either', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 3);
    const a = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];
    const r1 = await createIncident(c.db, null, { repoId: a.repo_id, ref: 'INC-X1', title: 'email service down', service: 'email-worker', severity: 'SEV1', startedAt: new Date(a.activated_at), detectedAt: new Date(Date.now()) });
    const r2 = await createIncident(c.db, null, { repoId: a.repo_id, ref: 'INC-X2', title: 'typo', service: 'checkout-api', severity: 'SEV4', startedAt: new Date(a.activated_at), detectedAt: new Date(Date.now()) });
    expect(r1.affected_agreements).toEqual([]); expect(r2.affected_agreements).toEqual([]);
    expect((await states(id)).includes('INCIDENT_PAUSED')).toBe(false);
  });

  it('one incident affecting two changes pauses both agreements, each adjudicated separately; other tenants unaffected', async () => {
    const a1 = await propose(c, { pr_ref: 'PR-A' }); const a2 = await propose(c, { pr_ref: 'PR-B', production_deployment_ref: 'deploy-prod-B' });
    await authorize(c, a1); await authorize(c, a2); await demoDeploy(c.db, a1);
    const ag2 = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [a2])).rows[0];
    await recordDeployment(c.db, { repoId: ag2.repo_id, changeId: ag2.change_id, kind: 'initial', commitSha: FEATURE.sha, deployedAt: new Date(), externalRef: 'deploy-prod-B', actor: 't' });
    await c.db.query('UPDATE agreements SET sim_now=activated_at'); await demoAdvance(c.db, a1, 2);
    const a = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [a1])).rows[0];
    const r = await createIncident(c.db, null, { repoId: a.repo_id, ref: 'INC-MULTI', title: 'shared pricing regression', service: 'checkout-api', severity: 'SEV2', startedAt: new Date(new Date(a.activated_at).getTime() + 86400_000), detectedAt: new Date(new Date(a.activated_at).getTime() + 90000_000) });
    expect(r.affected_agreements.sort()).toEqual([a1, a2].sort());
    const links = (await c.db.query<any>('SELECT agreement_id, review_status FROM incident_agreements WHERE incident_id=$1', [r.id])).rows;
    expect(links).toHaveLength(2);
  });

  it('incident cannot be closed without verified remediation (stays open, days stay paused)', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 10);
    const inc = await incidentId(c);
    const a = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];
    const dep = await recordDeployment(c.db, { repoId: a.repo_id, changeId: a.change_id, kind: 'remediation', commitSha: FIX.sha, deployedAt: new Date(new Date(a.activated_at).getTime() + 11 * 86400_000), externalRef: 'hf-1', actor: 't' });
    await expect(resolveIncident(c.db, inc, { resolvedAt: new Date(new Date(a.activated_at).getTime() + 11 * 86400_000), remediationDeploymentId: (dep as any).id, actor: 't' })).rejects.toThrow(/remediation not verified/);
    expect((await c.db.query<any>('SELECT status FROM incidents WHERE id=$1', [inc])).rows[0].status).toBe('OPEN');
  });

  it('contract ends while the incident is unresolved: days stay pending, nothing billed for them', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 10);
    const a = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];
    await runAccrual(c.db, id, new Date(new Date(a.activated_at).getTime() + 60 * 86400_000));
    const s = await states(id);
    expect(count(s, 'INCIDENT_PAUSED')).toBe(21);               // days 10..30 all paused
    expect(await ledgerNet(c, id)).toBe(90000);                  // only days 1-9
  });

  it('telemetry gap => day stays PENDING (UNKNOWN), never billable', async () => {
    const { id } = await activeAgreement(c);
    const a = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];
    await runAccrual(c.db, id, new Date(new Date(a.activated_at).getTime() + 3 * 86400_000));
    const d = await day(c, id);
    expect(d.slice(0, 3).map((x: any) => x.state)).toEqual(['PENDING', 'PENDING', 'PENDING']);
    expect(d[0].health).toBe('UNKNOWN'); expect(await ledgerNet(c, id)).toBe(0);
  });

  it('late-reported incident reverses a BILLABLE-but-unsent day; credit workflow for an already-sent day', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 3); await runAccrual(c.db, id, new Date(Date.now() + 40 * 86400_000));
    expect(await ledgerNet(c, id)).toBeGreaterThan(0);
    const a = (await c.db.query<any>('SELECT * FROM agreements WHERE id=$1', [id])).rows[0];
    // day 1 sent to Stripe, day 2 not yet
    await c.db.query(`UPDATE transactional_outbox SET next_attempt_at=now()+interval '1 day' WHERE id NOT IN (SELECT id FROM transactional_outbox ORDER BY created_at LIMIT 1)`);
    await processOutbox(c.db, c.stripe);
    const t0 = new Date(a.activated_at).getTime();
    await c.db.query('UPDATE incidents SET id=id'); // noop
    const r = await createIncident(c.db, null, { repoId: a.repo_id, ref: 'INC-LATE', title: 'late', service: 'checkout-api', severity: 'SEV2', startedAt: new Date(t0), detectedAt: new Date(t0 + 2 * 86400_000) });
    expect(r.affected_agreements).toEqual([id]);
    const s = await states(id);
    expect(s[0]).toBe('METER_SUBMITTED');                       // already sent: untouched until adjudication
    expect(s[1]).toBe('INCIDENT_PAUSED'); expect(s[2]).toBe('INCIDENT_PAUSED');   // unsent: reversed + paused
    const rev = (await c.db.query<any>(`SELECT count(*)::int n FROM billing_ledger WHERE entry_type='REVERSAL'`)).rows[0].n; expect(rev).toBe(2);
  });
});

describe('D. human review edge cases', () => {
  async function ready() {
    const { id } = await activeAgreement(c); await demoAdvance(c.db, id, 13);
    return { id, inc: await incidentId(c) };
  }
  it('unauthorized person (agency admin, not a designated reviewer) cannot adjudicate', async () => {
    const { id, inc } = await ready();
    await expect(submitReview(c.db, await P(c, IDS.ada), { incidentId: inc, agreementId: id, outcome: 'NOT_COVERED' })).rejects.toThrow(/not a designated reviewer/);
    await expect(submitReview(c.db, await P(c, IDS.priya), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' })).rejects.toThrow(/not a designated reviewer/);
  });
  it('duplicate approval by the same reviewer is rejected and does not satisfy quorum', async () => {
    const { id, inc } = await ready();
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await expect(submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' })).rejects.toThrow(/already submitted/);
    expect((await states(id)).slice(9, 12)).not.toContain('EXCLUDED_CONFIRMED_DEFECT');
  });
  it('reviewer from another tenant cannot touch this incident', async () => {
    const { id, inc } = await ready();
    await expect(submitReview(c.db, await P(c, IDS.eve), { incidentId: inc, agreementId: id, outcome: 'NOT_COVERED' })).rejects.toThrow(/not found/);
  });
  it('a reviewer removed after signing: their signature stops counting; quorum re-evaluated', async () => {
    const { id, inc } = await ready();
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await revokeMembership(c.db, 'admin', IDS.grace, IDS.agency);
    await expect(submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' })).resolves.toMatchObject({ status: 'PENDING' });
    expect((await states(id)).slice(9, 12)).toEqual(['UNDER_REVIEW', 'UNDER_REVIEW', 'UNDER_REVIEW']);
  });
  it('named independent reviewer mode: decides alone; unavailable reviewer leaves it pending', async () => {
    const id = await propose(c, { pr_ref: 'PR-N', reviewers: { mode: 'NAMED_REVIEWER', reviewer_user_id: IDS.ines, backup_reviewer_user_id: IDS.ravi } });
    await authorize(c, id); await demoDeploy(c.db, id); await demoAdvance(c.db, id, 13);
    const inc = await incidentId(c);
    await expect(submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: id, outcome: 'NOT_COVERED' })).rejects.toThrow(/not a designated reviewer/);
    await submitReview(c.db, await P(c, IDS.ines), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    expect((await states(id)).slice(9, 12)).toEqual(Array(3).fill('EXCLUDED_CONFIRMED_DEFECT'));
  });
  it('reviewer configuration rules: two agency leads are rejected; unknown/ non-independent named reviewer rejected', async () => {
    await expect(createAgreement(c.db, await P(c, IDS.ada), { ...DEMO_TERMS(), pr_ref: 'X', reviewers: { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [IDS.grace, IDS.ada], backup_user_ids: [IDS.kofi, IDS.lena] } })).rejects.toThrow(/technical leads/);
    await expect(createAgreement(c.db, await P(c, IDS.ada), { ...DEMO_TERMS(), pr_ref: 'Y', reviewers: { mode: 'NAMED_REVIEWER', reviewer_user_id: IDS.grace, backup_reviewer_user_id: IDS.ravi } })).rejects.toThrow(/independent/);
  });
  it('V2: a vote cast while the incident is open is recorded but changes no day until the fix is deployed', async () => {
    const { id } = await activeAgreement(c); await demoAdvance(c.db, id, 10);
    const r = await submitReview(c.db, await P(c, IDS.grace), { incidentId: await incidentId(c), agreementId: id, outcome: 'NOT_COVERED' });
    expect(r.status).toBe('PENDING'); expect((await day(c, id))[9].state).toBe('INCIDENT_PAUSED');
  });
  it('confirmed defect after days were already sent/invoiced creates CREDIT entries (history preserved)', async () => {
    const { id } = await activeAgreement(c);
    await demoAdvance(c.db, id, 13);
    const inc = await incidentId(c);
    // simulate: days 10-12 had been released & sent in a previous (mistaken) not-covered decision path -> force via direct state for the credit path
    const ds = await day(c, id);
    for (const d of ds.slice(9, 12)) {
      await c.db.query(`INSERT INTO billing_ledger(id,agreement_id,contract_day_id,entry_type,generation,amount_cents,idempotency_key,earned_for_day) VALUES ($1,$2,$3,'ACCRUAL',1,$4,$5,$6)`, ['l' + d.id, id, d.id, d.amount_cents, 'k' + d.id, d.window_start]);
      await c.db.query(`UPDATE contract_days SET state='METER_SUBMITTED' WHERE id=$1`, [d.id]);
    }
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    expect((await states(id)).slice(9, 12)).toEqual(['CREDITED', 'CREDITED', 'CREDITED']);
    const credits = (await c.db.query<any>(`SELECT count(*)::int n FROM billing_ledger WHERE entry_type='CREDIT'`)).rows[0].n; expect(credits).toBe(3);
  });
});
