import type { Db } from '../db/db.js';
import { HttpError, effectiveTerms, newId } from './common.js';
import { recordDeployment } from './agreements.js';
import { createIncident, resolveIncident } from './incidents.js';
import { runAccrual } from './accrual.js';
import { FIX, BASELINE_COMMIT, BANNER_SHA, DEPLOY_REFS, incidentEvidence } from '../fixtures/northstar.js';
import { agreementNow } from './reviews.js';

const DAY = 86_400_000;
export const DEFECT_DAYS = { first: 10, fixedAtStartOfDay: 13 };

/** DEMO MODE ONLY. Simulates the production CI/CD "deploy" event for the covered change. Real time. */
export async function demoDeploy(db: Db, agreementId: string) {
  const a = (await db.query<any>('SELECT * FROM agreements WHERE id=$1', [agreementId])).rows[0];
  if (!a) throw new HttpError(404, 'agreement not found');
  if (a.status !== 'ACCEPTED' || a.payment_status !== 'AUTHORIZED') throw new HttpError(409, 'deployment only counts after mutual acceptance and webhook-verified payment authorization');
  const { terms } = await effectiveTerms(db, a.id);
  const at = new Date();
  await recordDeployment(db, { repoId: a.repo_id, changeId: a.change_id, kind: 'initial', commitSha: terms.accepted_commit_sha, deployedAt: at, externalRef: terms.production_deployment_ref, actor: 'demo-ci' });
  await recordDeployment(db, { repoId: a.repo_id, changeId: null, kind: 'unrelated', commitSha: BASELINE_COMMIT.sha, deployedAt: new Date(at.getTime() - 86_400_000), externalRef: DEPLOY_REFS.baseline, actor: 'demo-ci' });
  const after = (await db.query<any>('SELECT * FROM agreements WHERE id=$1', [a.id])).rows[0];
  if (after.status === 'ACTIVE') await db.query('UPDATE agreements SET sim_now=$2 WHERE id=$1', [a.id, at]);
  return { status: after.status, deployed_at: at.toISOString() };
}

/** DEMO MODE ONLY. Advances the SIMULATED product clock through day N, generating deterministic telemetry + the day-10 regression. */
export async function demoAdvance(db: Db, agreementId: string, throughDay: number, opts: { autoFix?: boolean; by?: number; atDayStart?: boolean } = {}) {
  const autoFix = opts.autoFix ?? true;
  const a0 = (await db.query<any>('SELECT * FROM agreements WHERE id=$1', [agreementId])).rows[0];
  if (!a0 || a0.status === 'PROPOSED' || a0.status === 'ACCEPTED') throw new HttpError(409, 'agreement is not active; deploy first');
  const start = new Date(a0.activated_at).getTime();
  const { terms } = await effectiveTerms(db, a0.id);
  const cur = Math.max(0, Math.round((agreementNow(a0).getTime() - start) / DAY));
  if (opts.by) throughDay = Math.min(30, cur + opts.by);
  if (throughDay > 30) throw new HttpError(422, 'the reliability window is 30 days');
  for (let d = cur + 1; d <= throughDay; d++) {
    const ws = start + (d - 1) * DAY;
    const bad = d >= DEFECT_DAYS.first && d < DEFECT_DAYS.fixedAtStartOfDay;
    const last = !!opts.atDayStart && d === throughDay; // V2 "Skip to day N": land 1h into day N (day N-1 is inside its 24h report window)
    for (const h of last ? [1] : [1, 13]) {
      await db.query('INSERT INTO health_observations(id,repo_id,service,observed_at,telemetry_available,error_rate,p95_ms,checks_passed,source) VALUES ($1,$2,$3,$4,true,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
        [newId('obs'), a0.repo_id, 'checkout-api', new Date(ws + h * 3600_000), bad ? 0.062 : 0.001, bad ? 640 : 210, !bad, 'DEMO_FIXTURE']);
    }
    if (d === 9) await recordDeployment(db, { repoId: a0.repo_id, changeId: null, kind: 'unrelated', commitSha: BANNER_SHA, deployedAt: new Date(ws + 2 * 3600_000), externalRef: DEPLOY_REFS.banner, actor: 'demo-ci' });
    const incExists = (await db.query<any>(`SELECT 1 FROM incidents WHERE repo_id=$1 AND ref='INC-001'`, [a0.repo_id])).rows[0];
    if (d === DEFECT_DAYS.first && !incExists) {
      await createIncident(db, null, { repoId: a0.repo_id, ref: 'INC-001', title: 'EUR checkout rejects some orders (amount mismatch) after multi-currency release', service: 'checkout-api', severity: 'SEV2', startedAt: new Date(ws), detectedAt: new Date(ws + 10 * 60_000), evidence: incidentEvidence(new Date(ws)) });
    }
    if (autoFix && d === DEFECT_DAYS.fixedAtStartOfDay) {
      const dep = await recordDeployment(db, { repoId: a0.repo_id, changeId: a0.change_id, kind: 'remediation', commitSha: FIX.sha, deployedAt: new Date(ws), externalRef: DEPLOY_REFS.fix, actor: 'demo-ci' });
      const inc = (await db.query<any>(`SELECT id FROM incidents WHERE repo_id=$1 AND ref='INC-001'`, [a0.repo_id])).rows[0];
      if (inc) await resolveIncident(db, inc.id, { resolvedAt: new Date(ws), remediationDeploymentId: dep.id, actor: 'demo-ci' });
    }
    const simAt = new Date(last ? ws + 3600_000 : ws + DAY);
    await db.query('UPDATE agreements SET sim_now=$2 WHERE id=$1', [a0.id, simAt]);
    await runAccrual(db, a0.id, simAt);
  }
  if (throughDay >= 30) { const end = new Date(start + 30 * DAY + terms.health_criteria.grace_hours * 3600_000); await db.query('UPDATE agreements SET sim_now=$2 WHERE id=$1', [a0.id, end]); await runAccrual(db, a0.id, end); }
  return { simulated_now: agreementNow((await db.query<any>('SELECT * FROM agreements WHERE id=$1', [a0.id])).rows[0]).toISOString() };
}

/** DEMO MODE ONLY. V2 "Fix deployed": the agency ships the fix NOW (simulated clock). Closes the open incident; billing restarts from here. */
export async function demoFixDeployed(db: Db, agreementId: string) {
  const a = (await db.query<any>('SELECT * FROM agreements WHERE id=$1', [agreementId])).rows[0];
  if (!a || a.status !== 'ACTIVE') throw new HttpError(409, 'agreement is not active');
  const inc = (await db.query<any>(`SELECT i.* FROM incidents i JOIN incident_agreements ia ON ia.incident_id=i.id WHERE ia.agreement_id=$1 AND i.status='OPEN' ORDER BY i.started_at LIMIT 1`, [a.id])).rows[0];
  if (!inc) throw new HttpError(409, 'no open incident to fix');
  const now = agreementNow(a);
  const dep = await recordDeployment(db, { repoId: a.repo_id, changeId: a.change_id, kind: 'remediation', commitSha: FIX.sha, deployedAt: now, externalRef: DEPLOY_REFS.fix, actor: 'demo-ci' });
  await db.query('INSERT INTO health_observations(id,repo_id,service,observed_at,telemetry_available,error_rate,p95_ms,checks_passed,source) VALUES ($1,$2,$3,$4,true,0.001,210,true,$5) ON CONFLICT DO NOTHING', [newId('obs'), a.repo_id, inc.service, new Date(now.getTime() + 1_800_000), 'DEMO_FIXTURE']);
  await resolveIncident(db, inc.id, { resolvedAt: now, remediationDeploymentId: dep.id, actor: 'demo-ci' });
  await runAccrual(db, a.id, now);
  return { fixed_at: now.toISOString() };
}
