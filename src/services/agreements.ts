import type { Db, Queryable } from '../db/db.js';
import { HttpError, Principal, audit, effectiveTerms, getAgreementFor, newId, partyOf } from './common.js';
import { TermsInput, buildTerms, hashTerms, type Terms } from '../domain/terms.js';
import { buildWindows } from '../domain/pricing.js';
import { designatedIds, hasAllBackups } from '../domain/adjudication.js';

async function validateReviewers(q: Queryable, agencyOrg: string, clientOrg: string, t: ReturnType<typeof TermsInput.parse>, requireBackup: boolean) {
  const cfg = t.reviewers;
  if (requireBackup && !hasAllBackups(cfg)) throw new HttpError(422, 'a named backup reviewer is required for every primary reviewer');
  const ids = designatedIds(cfg);
  const r = await q.query<any>(`SELECT m.user_id, m.org_id, m.role, o.kind FROM memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id = ANY($1::text[]) AND m.revoked_at IS NULL`, [ids]);
  const lead = (id: string | undefined, org: string) => !!id && r.rows.some((x: any) => x.user_id === id && x.role === 'tech_lead' && x.org_id === org);
  const indep = (id: string | undefined) => !!id && r.rows.some((x: any) => x.user_id === id && x.role === 'reviewer' && x.kind === 'independent');
  if (cfg.mode === 'DUAL_TECH_LEADS') {
    const leads = cfg.tech_lead_user_ids.map((id) => r.rows.find((x: any) => x.user_id === id && x.role === 'tech_lead' && (x.org_id === agencyOrg || x.org_id === clientOrg)));
    if (leads.some((l) => !l)) throw new HttpError(422, 'both designated reviewers must be active technical leads of the agency or the client');
    if (!leads.some((l: any) => l.org_id === clientOrg) || !leads.some((l: any) => l.org_id === agencyOrg)) throw new HttpError(422, 'dual approval requires one technical lead from each party');
    // Each backup stands in for one seat, so it must be an active technical lead of the SAME party as that seat's primary.
    cfg.backup_user_ids?.forEach((b, i) => { if (!lead(b, leads[i].org_id)) throw new HttpError(422, `backup reviewer ${i + 1} must be an active technical lead of the same party as primary reviewer ${i + 1}`); });
  } else {
    if (!indep(cfg.reviewer_user_id)) throw new HttpError(422, 'named reviewer must be an active reviewer of an independent organization');
    if (cfg.backup_reviewer_user_id && !indep(cfg.backup_reviewer_user_id)) throw new HttpError(422, 'the backup reviewer must be an active reviewer of an independent organization');
  }
}

export async function createAgreement(db: Db, p: Principal, raw: unknown) {
  const parsed = TermsInput.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, 'invalid agreement terms: ' + parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const input = parsed.data;
  const agencyM = p.memberships.find((m) => m.kind === 'agency' && m.role === 'admin');
  if (!agencyM) throw new HttpError(403, 'only an agency admin can propose agreements');
  return db.tx(async (q) => {
    const client = (await q.query<any>(`SELECT * FROM organizations WHERE id=$1 AND kind='client'`, [input.client_org_id])).rows[0];
    if (!client) throw new HttpError(422, 'unknown client');
    if (client.payment_health !== 'OK') throw new HttpError(409, 'client payment authorization requires attention; new agreements are blocked until payment is recovered');
    const repo = (await q.query<any>('SELECT * FROM repositories WHERE id=$1 AND org_id=$2', [input.repository_id, agencyM.org_id])).rows[0];
    if (!repo) throw new HttpError(422, 'repository not found for this agency');
    const commit = await q.query('SELECT 1 FROM repo_commits WHERE repo_id=$1 AND sha=$2', [repo.id, input.accepted_commit_sha]);
    if (!commit.rows[0]) throw new HttpError(422, 'accepted commit SHA does not exist in the connected repository');
    await validateReviewers(q, agencyM.org_id, client.id, input, true);
    const terms = buildTerms(input);
    const existing = (await q.query<any>('SELECT * FROM code_changes WHERE repo_id=$1 AND pr_ref=$2', [repo.id, input.pr_ref])).rows[0];
    let changeId = existing?.id as string;
    if (existing && existing.accepted_commit_sha !== input.accepted_commit_sha) throw new HttpError(409, 'this change already exists with a different accepted commit');
    if (!existing) {
      changeId = newId('chg');
      await q.query('INSERT INTO code_changes(id,repo_id,pr_ref,title,target_branch,accepted_commit_sha) VALUES ($1,$2,$3,$4,$5,$6)', [changeId, repo.id, input.pr_ref, input.title, input.target_branch, input.accepted_commit_sha]);
    }
    const id = newId('agr');
    await q.query('INSERT INTO agreements(id,agency_org_id,client_org_id,repo_id,change_id,created_by,requires_backup_reviewer) VALUES ($1,$2,$3,$4,$5,$6,true)', [id, agencyM.org_id, client.id, repo.id, changeId, p.userId]);
    await q.query('INSERT INTO agreement_versions(id,agreement_id,version,terms,terms_hash,created_by) VALUES ($1,$2,1,$3,$4,$5)', [newId('av'), id, JSON.stringify(terms), hashTerms(terms), p.userId]);
    await audit(q, p.userId, 'AGREEMENT_PROPOSED', 'agreement', id, id, { max_fee_cents: terms.max_fee_cents, terms_hash: hashTerms(terms) });
    return { id, version: 1 };
  });
}

/** New version (amendment). Active agreements may not change fee, commit or deployment: earned values are never rewritten. */
export async function amendAgreement(db: Db, p: Principal, agreementId: string, raw: unknown) {
  const parsed = TermsInput.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, 'invalid agreement terms: ' + parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return db.tx(async (q) => {
    const a = await getAgreementFor(q, p, agreementId, { forUpdate: true });
    if (partyOf(p, a) !== 'agency') throw new HttpError(403, 'only the agency admin can propose an amendment');
    if (['COMPLETED', 'CANCELLED'].includes(a.status)) throw new HttpError(409, 'agreement is closed');
    const eff = await effectiveTerms(q, a.id);
    const cur = { ...eff, terms: { ...eff.terms, currency: eff.terms.currency ?? 'USD' } }; // terms stored before multi-currency are USD
    const next = buildTerms(parsed.data);
    // A Stripe customer/subscription is created in one currency as soon as payment authorization starts; it can never change after that.
    if (a.payment_status !== 'NONE' && cur.terms.currency !== next.currency) throw new HttpError(409, 'the billing currency cannot change once payment authorization has started');
    if (a.status === 'ACTIVE') {
      const frozen: (keyof Terms)[] = ['max_fee_cents', 'currency', 'accepted_commit_sha', 'production_deployment_ref', 'pr_ref', 'repository_id', 'client_org_id'];
      for (const k of frozen) if (JSON.stringify(cur.terms[k]) !== JSON.stringify(next[k])) throw new HttpError(409, `amendment of an active agreement may not change ${String(k)}`);
    }
    await validateReviewers(q, a.agency_org_id, a.client_org_id, parsed.data, a.requires_backup_reviewer);
    const latest = (await q.query<any>('SELECT max(version) v FROM agreement_versions WHERE agreement_id=$1', [a.id])).rows[0].v as number;
    const v = latest + 1;
    await q.query('INSERT INTO agreement_versions(id,agreement_id,version,terms,terms_hash,created_by) VALUES ($1,$2,$3,$4,$5,$6)', [newId('av'), a.id, v, JSON.stringify(next), hashTerms(next), p.userId]);
    await audit(q, p.userId, 'AGREEMENT_AMENDMENT_PROPOSED', 'agreement', a.id, a.id, { version: v, terms_hash: hashTerms(next) });
    return { id: a.id, version: v };
  });
}

export async function acceptAgreement(db: Db, p: Principal, agreementId: string, version: number, now = new Date()) {
  return db.tx(async (q) => {
    const a = await getAgreementFor(q, p, agreementId, { forUpdate: true });
    const party = partyOf(p, a);
    if (!party) throw new HttpError(403, 'only an admin of a party to this agreement can accept');
    const latest = (await q.query<any>('SELECT * FROM agreement_versions WHERE agreement_id=$1 ORDER BY version DESC LIMIT 1', [a.id])).rows[0];
    if (latest.version !== version) throw new HttpError(409, `only the latest version (${latest.version}) can be accepted`);
    if (['COMPLETED', 'CANCELLED'].includes(a.status)) throw new HttpError(409, 'agreement is closed');
    const dup = await q.query('SELECT 1 FROM agreement_acceptances WHERE agreement_id=$1 AND version=$2 AND party=$3', [a.id, version, party]);
    if (dup.rows[0]) throw new HttpError(409, 'already accepted by this party');
    await q.query('INSERT INTO agreement_acceptances(id,agreement_id,version,party,user_id,terms_hash,accepted_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [newId('acc'), a.id, version, party, p.userId, latest.terms_hash, now]);
    await audit(q, p.userId, 'AGREEMENT_ACCEPTED', 'agreement', a.id, a.id, { version, party, terms_hash: latest.terms_hash });
    const both = (await q.query<any>('SELECT count(*)::int n FROM agreement_acceptances WHERE agreement_id=$1 AND version=$2', [a.id, version])).rows[0].n === 2;
    if (both) {
      await q.query(`UPDATE agreements SET current_version=$2, status=CASE WHEN status='PROPOSED' THEN 'ACCEPTED' ELSE status END WHERE id=$1`, [a.id, version]);
      await audit(q, 'system', 'AGREEMENT_VERSION_EFFECTIVE', 'agreement', a.id, a.id, { version });
    }
    await tryActivate(q, a.id);
    return { both_accepted: both };
  });
}

/** Activation gate: mutual acceptance + webhook-verified payment authorization + matching production deployment AFTER both. Idempotent. */
export async function tryActivate(q: Queryable, agreementId: string): Promise<boolean> {
  const a = (await q.query<any>('SELECT * FROM agreements WHERE id=$1 FOR UPDATE', [agreementId])).rows[0];
  if (a.status !== 'ACCEPTED' || a.payment_status !== 'AUTHORIZED') return false;
  const { terms, version } = await effectiveTerms(q, a.id);
  const acc = (await q.query<any>('SELECT max(accepted_at) t, count(*)::int n FROM agreement_acceptances WHERE agreement_id=$1 AND version=$2', [a.id, version])).rows[0];
  if (acc.n !== 2) return false;
  if (a.requires_backup_reviewer) {
    // Terms signed under the backup rule: every primary AND backup must be named and still an active member, or the change cannot start earning.
    const ids = designatedIds(terms.reviewers);
    const act = await q.query<any>(`SELECT DISTINCT user_id FROM memberships WHERE user_id = ANY($1::text[]) AND revoked_at IS NULL AND role IN ('tech_lead','reviewer')`, [ids]);
    if (!hasAllBackups(terms.reviewers) || act.rows.length !== ids.length) {
      const last = (await q.query<any>(`SELECT 1 FROM audit_log WHERE agreement_id=$1 AND action='ACTIVATION_BLOCKED_REVIEWERS' AND details->>'version'=$2`, [a.id, String(version)])).rows[0];
      if (!last) await audit(q, 'system', 'ACTIVATION_BLOCKED_REVIEWERS', 'agreement', a.id, a.id, { version, reason: 'a primary or backup reviewer is missing or no longer active' });
      return false;
    }
  }
  const gate = new Date(Math.max(new Date(acc.t).getTime(), new Date(a.payment_authorized_at).getTime()));
  const d = (await q.query<any>(
    // Fixture deployments must carry the deployment id named in the terms. A verified GitHub production deployment is matched
    // on the accepted commit instead (GitHub assigns its id only at deploy time); the commit check above applies to both.
    `SELECT * FROM deployments WHERE repo_id=$1 AND change_id=$2 AND environment='production' AND kind='initial' AND commit_sha=$3 AND (external_ref=$4 OR source='github') AND deployed_at >= $5 ORDER BY deployed_at LIMIT 1`,
    [a.repo_id, a.change_id, terms.accepted_commit_sha, terms.production_deployment_ref, gate])).rows[0];
  if (!d) return false;
  const deployedAt = new Date(d.deployed_at);
  await q.query(`UPDATE agreements SET status='ACTIVE', activated_at=$2 WHERE id=$1`, [a.id, deployedAt]);
  for (const w of buildWindows(deployedAt)) {
    await q.query('INSERT INTO contract_days(id,agreement_id,day_index,window_start,window_end,amount_cents) VALUES ($1,$2,$3,$4,$5,$6)', [newId('day'), a.id, w.dayIndex, w.start, w.end, terms.daily_allocation_cents[w.dayIndex - 1]]);
  }
  await audit(q, 'system', 'AGREEMENT_ACTIVATED', 'agreement', a.id, a.id, { deployment_id: d.id, window_start: deployedAt.toISOString() });
  return true;
}

/** Record a production deployment event (from CI/CD fixture in the MVP). Mismatched commits never activate an agreement. */
export async function recordDeployment(db: Db, input: { repoId: string; changeId: string | null; kind: 'initial' | 'remediation' | 'rollback' | 'unrelated'; commitSha: string; deployedAt: Date; externalRef: string; environment?: string; source?: 'fixture' | 'github'; actor: string }) {
  return db.tx(async (q) => {
    const c = await q.query('SELECT 1 FROM repo_commits WHERE repo_id=$1 AND sha=$2', [input.repoId, input.commitSha]);
    if (!c.rows[0]) throw new HttpError(422, 'deployment commit does not exist in repository');
    const id = newId('dep');
    const ins = await q.query('INSERT INTO deployments(id,repo_id,change_id,environment,kind,commit_sha,deployed_at,external_ref,source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (repo_id, external_ref) DO NOTHING RETURNING id', [id, input.repoId, input.changeId, input.environment ?? 'production', input.kind, input.commitSha, input.deployedAt, input.externalRef, input.source ?? 'fixture']);
    if (!ins.rows[0]) return { id: (await q.query<any>('SELECT id FROM deployments WHERE repo_id=$1 AND external_ref=$2', [input.repoId, input.externalRef])).rows[0].id, duplicate: true };
    let mismatch = false;
    if (input.changeId && input.kind === 'initial') {
      const ch = (await q.query<any>('SELECT accepted_commit_sha FROM code_changes WHERE id=$1', [input.changeId])).rows[0];
      mismatch = ch.accepted_commit_sha !== input.commitSha;
    }
    await audit(q, input.actor, mismatch ? 'DEPLOYMENT_RECORDED_SHA_MISMATCH' : 'DEPLOYMENT_RECORDED', 'deployment', id, null, { ...input, deployedAt: input.deployedAt.toISOString() });
    const ags = await q.query<any>(`SELECT id FROM agreements WHERE change_id=$1 AND status='ACCEPTED'`, [input.changeId]);
    for (const a of ags.rows) await tryActivate(q, a.id);
    return { id, duplicate: false, sha_mismatch: mismatch };
  });
}
