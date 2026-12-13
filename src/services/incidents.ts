import type { Db, Queryable } from '../db/db.js';
import { emit } from '../notify/notifier.js';
import { HttpError, Principal, SYSTEM, audit, effectiveTerms, newId, sha256 } from './common.js';
import { changeLiveThroughout, type DeploymentEvent } from '../domain/health.js';
import { syncIncidentPauses, transition } from './accrual.js';
import { overlaps } from '../domain/pricing.js';
import { reevaluateReview } from './reviews.js';
import { redactDeep } from '../ai/redact.js';

export interface IncidentInput {
  repoId: string; ref: string; title: string; service: string; severity: 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4';
  detectedAt: Date; startedAt: Date;
  evidence?: { kind: 'test' | 'log' | 'metric'; ref_key: string; payload: unknown }[];
  reopensIncidentId?: string;
}

export async function createIncident(db: Db, p: Principal | null, input: IncidentInput) {
  return db.tx(async (q) => {
    const repo = (await q.query<any>('SELECT * FROM repositories WHERE id=$1', [input.repoId])).rows[0];
    if (!repo) throw new HttpError(404, 'repository not found');
    if (p && !p.memberships.some((m) => m.org_id === repo.org_id)) throw new HttpError(404, 'repository not found'); // tenant isolation
    if (input.startedAt.getTime() > input.detectedAt.getTime()) throw new HttpError(422, 'incident cannot start after it was detected');
    const id = newId('inc');
    await q.query('INSERT INTO incidents(id,org_id,repo_id,ref,title,service,severity,detected_at,started_at,reopens_incident_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [id, repo.org_id, repo.id, input.ref, input.title, input.service, input.severity, input.detectedAt, input.startedAt, input.reopensIncidentId ?? null]);
    const actor = p?.userId ?? SYSTEM;
    // Potentially affected agreements: ACTIVE, same repo, covered change live at incident start, service in the agreed health scope, severity qualifies.
    const deps = (await q.query<any>('SELECT * FROM deployments WHERE repo_id=$1', [repo.id])).rows.map((d): DeploymentEvent => ({ ...d, deployed_at: new Date(d.deployed_at) }));
    const ags = (await q.query<any>(`SELECT * FROM agreements WHERE repo_id=$1 AND status IN ('ACTIVE','COMPLETED') AND activated_at IS NOT NULL`, [repo.id])).rows;
    const affected: string[] = [];
    for (const a of ags) {
      const { terms } = await effectiveTerms(q, a.id);
      if (!terms.health_criteria.services.includes(input.service)) continue;
      const wStart = new Date(a.activated_at), wEnd = new Date(wStart.getTime() + 30 * 86400_000);
      if (!overlaps(wStart, wEnd, input.startedAt, new Date(8.64e15))) continue; // starts after the reliability period ended
      if (!terms.qualifying_severities.includes(input.severity)) continue;
      if (!changeLiveThroughout(deps, a.change_id, input.startedAt, new Date(input.startedAt.getTime() + 1))) continue;
      await q.query('INSERT INTO incident_agreements(incident_id,agreement_id) VALUES ($1,$2)', [id, a.id]);
      affected.push(a.id);
    }
    // Deployment + commit history are always attached as retrieved evidence.
    for (const d of deps.filter((d) => d.deployed_at <= input.detectedAt)) {
      const row = d as any;
      await addEvidence(q, id, 'deployment', row.external_ref, { external_ref: row.external_ref, kind: row.kind, commit_sha: row.commit_sha, environment: row.environment, deployed_at: row.deployed_at.toISOString(), change_id: row.change_id });
    }
    const commits = (await q.query<any>('SELECT sha,message,author,committed_at FROM repo_commits WHERE repo_id=$1 ORDER BY committed_at', [repo.id])).rows;
    for (const c of commits) await addEvidence(q, id, 'commit', c.sha, { sha: c.sha, message: c.message, author: c.author, committed_at: new Date(c.committed_at).toISOString() });
    for (const e of input.evidence ?? []) await addEvidence(q, id, e.kind, e.ref_key, e.payload);
    await audit(q, actor, 'INCIDENT_OPENED', 'incident', id, null, { ref: input.ref, severity: input.severity, service: input.service, affected_agreements: affected });
    for (const agId of affected) {
      await syncIncidentPauses(q, agId, actor, input.detectedAt); await audit(q, actor, 'INCIDENT_LINKED', 'incident', id, agId, {});
      await emit(q, 'INCIDENT_OPENED', { key: `incident_opened:${id}:${agId}`, agreementId: agId, incidentId: id, message: `${input.ref} opened (${input.severity}, ${input.service}).` });
      await emit(q, 'CHANGE_PAUSED', { key: `change_paused:${id}:${agId}`, agreementId: agId, incidentId: id, message: `Accrual for this change is paused while ${input.ref} is open.` });
    }
    return { id, affected_agreements: affected };
  });
}

async function addEvidence(q: Queryable, incidentId: string, kind: string, refKey: string, rawPayload: unknown) {
  const payload = redactDeep(rawPayload); // raw secrets are never persisted
  await q.query('INSERT INTO incident_evidence(id,incident_id,kind,ref_key,payload,content_hash) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (incident_id,kind,ref_key) DO NOTHING', [newId('ev'), incidentId, kind, refKey, JSON.stringify(payload), sha256(JSON.stringify(payload))]);
}

/** Close an incident. Needs a remediation deployment AND a passing post-deploy check; otherwise it stays open (no silent closure). */
export async function resolveIncident(db: Db, incidentId: string, args: { resolvedAt: Date; remediationDeploymentId: string; actor: string }) {
  return db.tx(async (q) => {
    const inc = (await q.query<any>('SELECT * FROM incidents WHERE id=$1 FOR UPDATE', [incidentId])).rows[0];
    if (!inc) throw new HttpError(404, 'incident not found');
    if (inc.status === 'RESOLVED') throw new HttpError(409, 'incident already resolved; open a new incident that references it to reopen');
    const dep = (await q.query<any>(`SELECT * FROM deployments WHERE id=$1 AND repo_id=$2 AND kind='remediation'`, [args.remediationDeploymentId, inc.repo_id])).rows[0];
    if (!dep) throw new HttpError(422, 'a remediation deployment for this repository is required to close the incident');
    const ok = (await q.query<any>(`SELECT 1 FROM health_observations WHERE repo_id=$1 AND service=$2 AND observed_at >= $3 AND telemetry_available AND checks_passed IS TRUE LIMIT 1`, [inc.repo_id, inc.service, dep.deployed_at])).rows[0];
    if (!ok) throw new HttpError(409, 'remediation not verified: no passing post-deployment checks observed; incident remains open', 'remediation_unverified');
    if (args.resolvedAt.getTime() < new Date(inc.started_at).getTime()) throw new HttpError(422, 'resolution precedes incident start');
    await q.query(`UPDATE incidents SET status='RESOLVED', resolved_at=$2, remediation_deployment_id=$3, remediation_verified=true WHERE id=$1`, [inc.id, args.resolvedAt, dep.id]);
    await addEvidence(q, inc.id, 'deployment', dep.external_ref, { external_ref: dep.external_ref, kind: dep.kind, commit_sha: dep.commit_sha, environment: dep.environment, deployed_at: new Date(dep.deployed_at).toISOString(), change_id: dep.change_id });
    await audit(q, args.actor, 'INCIDENT_RESOLVED', 'incident', inc.id, null, { resolved_at: args.resolvedAt.toISOString(), remediation_deployment: dep.external_ref });
    // Days paused only because the incident was still open, but beyond its final interval, go back to normal evaluation.
    const links = (await q.query<any>(`SELECT ia.agreement_id FROM incident_agreements ia WHERE ia.incident_id=$1`, [inc.id])).rows;
    for (const l of links) {
      const days = (await q.query<any>(`SELECT * FROM contract_days WHERE agreement_id=$1 AND state='INCIDENT_PAUSED' ORDER BY day_index`, [l.agreement_id])).rows;
      for (const d of days) if (!overlaps(new Date(d.window_start), new Date(d.window_end), new Date(inc.started_at), args.resolvedAt))
        await transition(q, d, 'PENDING', 'released: day lies after the incident was resolved', args.actor);
    }
    // Votes cast while the incident was open now take effect.
    const resolvedInc = (await q.query<any>('SELECT * FROM incidents WHERE id=$1', [inc.id])).rows[0];
    for (const l of links) {
      if ((await q.query('SELECT 1 FROM review_decisions WHERE incident_id=$1 AND agreement_id=$2', [inc.id, l.agreement_id])).rows[0]) {
        const ag = (await q.query<any>('SELECT * FROM agreements WHERE id=$1', [l.agreement_id])).rows[0];
        await reevaluateReview(q, ag, resolvedInc, args.actor);
      }
    }
    for (const l of links) {
      await emit(q, 'FIX_DEPLOYED', { key: `fix_deployed:${inc.id}:${l.agreement_id}`, agreementId: l.agreement_id, incidentId: inc.id, message: `${inc.ref}: fix deployed and verified; the incident is resolved.` });
      const st = (await q.query<any>('SELECT review_status FROM incident_agreements WHERE incident_id=$1 AND agreement_id=$2', [inc.id, l.agreement_id])).rows[0]?.review_status;
      if (!['CONFIRMED_COVERED_DEFECT', 'NOT_COVERED', 'UNRESOLVED'].includes(st)) await emit(q, 'VOTE_NEEDED', { key: `vote_needed:${inc.id}:${l.agreement_id}`, agreementId: l.agreement_id, incidentId: inc.id, message: `${inc.ref}: designated reviewers can now decide whether this was a covered defect.` });
    }
    return { id: inc.id };
  });
}
