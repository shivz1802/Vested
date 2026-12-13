import crypto from 'node:crypto';
import type { Db } from '../db/db.js';
import { audit, newId } from '../services/common.js';
import { recordDeployment } from '../services/agreements.js';
import { redactSecrets } from '../ai/redact.js';
import type { GitHub } from './client.js';

/** X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(secret, raw body), compared in constant time. */
export function verifyGithubSignature(secret: string, raw: Buffer, header: string | undefined): boolean {
  if (!secret || !header || !header.startsWith('sha256=')) return false;
  const want = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(header);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

export interface DeploymentItem { full_name: string; deployment_id: number; sha: string; environment: string; deployed_at: string; via: 'webhook' | 'reconciliation' }
const isProduction = (env: unknown) => typeof env === 'string' && env.toLowerCase() === 'production';

async function enqueue(db: Db, item: DeploymentItem) {
  // One row per GitHub deployment, however many deliveries (or reconciliation passes) report it.
  const r = await db.query('INSERT INTO integration_outbox(id,kind,dedupe_key,payload) VALUES ($1,$2,$3,$4) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id',
    [newId('iob'), 'GITHUB_DEPLOYMENT', `github:${item.full_name.toLowerCase()}:${item.deployment_id}`, JSON.stringify(item)]);
  return !!r.rows[0];
}

/**
 * Signature first (nothing is stored on failure), then persist the delivery id, then process idempotently.
 * Only `deployment_status` with state=success in the production environment queues work. The `deployment_status`
 * payload carries the full deployment, so deliveries can arrive in any order: a late `deployment` or an older
 * `pending` status after `success` changes nothing, and duplicates collapse on the deployment id.
 */
export async function handleGithubWebhook(db: Db, gh: GitHub | null, secret: string, raw: Buffer, headers: { signature?: string; event?: string; delivery?: string }) {
  if (!verifyGithubSignature(secret, raw, headers.signature)) throw Object.assign(new Error('invalid signature'), { status: 400 });
  if (!headers.delivery || !/^[A-Za-z0-9-]{8,80}$/.test(headers.delivery) || !headers.event) throw Object.assign(new Error('missing delivery headers'), { status: 400 });
  let payload: any; try { payload = JSON.parse(raw.toString('utf8')); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
  const ins = await db.query('INSERT INTO github_webhook_events(delivery_id,event,payload) VALUES ($1,$2,$3) ON CONFLICT (delivery_id) DO NOTHING RETURNING delivery_id', [headers.delivery, headers.event, JSON.stringify(payload)]);
  const row = (await db.query<any>('SELECT status FROM github_webhook_events WHERE delivery_id=$1', [headers.delivery])).rows[0];
  if (!ins.rows[0] && ['PROCESSED', 'IGNORED'].includes(row.status)) return { status: 'duplicate' as const };
  const done = async (status: 'PROCESSED' | 'IGNORED', note: string) => { await db.query('UPDATE github_webhook_events SET status=$2, note=$3, processed_at=now() WHERE delivery_id=$1', [headers.delivery, status, note]); return { status: status === 'PROCESSED' ? 'processed' as const : 'ignored' as const, note }; };
  try {
    if (headers.event !== 'deployment_status') return done('IGNORED', headers.event === 'deployment' ? 'deployment created; waiting for a success status' : `event ${headers.event} not used`);
    const st = payload.deployment_status, dep = payload.deployment, full = payload.repository?.full_name;
    if (!st || !dep || typeof full !== 'string') return done('IGNORED', 'malformed deployment_status payload');
    const env = st.environment ?? dep.environment;
    if (!isProduction(env)) return done('IGNORED', `environment ${String(env)} is not production`);
    if (st.state !== 'success') return done('IGNORED', `state ${String(st.state)} is not success`);
    if (typeof dep.sha !== 'string' || !/^[0-9a-f]{40}$/.test(dep.sha)) return done('IGNORED', 'deployment has no commit sha');
    await enqueue(db, { full_name: full, deployment_id: Number(dep.id), sha: dep.sha, environment: 'production', deployed_at: String(st.created_at ?? dep.created_at), via: 'webhook' });
    await processIntegrationOutbox(db, gh).catch((e) => console.error('[github] outbox', e.message)); // durable: the worker retries
    return done('PROCESSED', 'queued production deployment');
  } catch (e: any) {
    await db.query(`UPDATE github_webhook_events SET status='FAILED', attempts=attempts+1, note=$2 WHERE delivery_id=$1`, [headers.delivery, String(e?.message).slice(0, 300)]);
    throw e;
  }
}

/** Apply queued deployments. A deployment maps to an agreement ONLY when its commit equals the change's accepted commit. */
export async function processIntegrationOutbox(db: Db, gh: GitHub | null, limit = 20) {
  let n = 0;
  for (let i = 0; i < limit; i++) {
    const item = await db.tx(async (q) => {
      const r = (await q.query<any>(`SELECT * FROM integration_outbox WHERE status='PENDING' AND next_attempt_at <= now() ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
      if (r) await q.query(`UPDATE integration_outbox SET attempts=attempts+1, next_attempt_at=now() + interval '5 minutes', updated_at=now() WHERE id=$1`, [r.id]); // lease
      return r;
    });
    if (!item) break;
    try {
      const res = await applyDeployment(db, gh, item.payload as DeploymentItem);
      await db.query('UPDATE integration_outbox SET status=$2, last_error=$3, updated_at=now() WHERE id=$1', [item.id, res.applied ? 'DONE' : 'IGNORED', res.applied ? null : res.reason]);
      n++;
    } catch (e: any) {
      const final = item.attempts + 1 >= 8;
      await db.query(`UPDATE integration_outbox SET status=$2, last_error=$3, next_attempt_at=now() + make_interval(mins => $4), updated_at=now() WHERE id=$1`, [item.id, final ? 'FAILED' : 'PENDING', String(e?.message).slice(0, 300), Math.min(60, 2 ** item.attempts)]);
    }
  }
  return n;
}

async function applyDeployment(db: Db, gh: GitHub | null, d: DeploymentItem): Promise<{ applied: boolean; reason?: string }> {
  const repo = (await db.query<any>('SELECT * FROM repositories WHERE lower(github_full_name)=lower($1)', [d.full_name])).rows[0];
  if (!repo) return { applied: false, reason: 'repository is not connected' };
  const change = (await db.query<any>('SELECT * FROM code_changes WHERE repo_id=$1 AND accepted_commit_sha=$2', [repo.id, d.sha])).rows[0];
  if (!change) {
    await audit(db, 'github', 'GITHUB_DEPLOYMENT_IGNORED', 'repository', repo.id, null, { deployment_id: d.deployment_id, sha: d.sha, reason: 'commit is not the accepted commit of any change' });
    return { applied: false, reason: 'commit is not an accepted commit' };
  }
  if (gh) await syncCommit(db, gh, repo.id, repo.github_full_name, d.sha, true).catch((e) => console.error('[github] evidence sync', e.message)); // evidence only; never blocks
  const r = await recordDeployment(db, { repoId: repo.id, changeId: change.id, kind: 'initial', commitSha: d.sha, deployedAt: new Date(d.deployed_at), externalRef: `github:${d.deployment_id}`, environment: 'production', source: 'github', actor: `github:${d.via}` });
  return { applied: true, reason: r.duplicate ? 'duplicate' : undefined };
}

/** Daily: ask GitHub for production deployments we may have missed (webhook outage) and queue them through the same outbox. */
export async function reconcileGithubDeployments(db: Db, gh: GitHub | null) {
  if (!gh) { console.log('[github] GITHUB_TOKEN not set: skipping deployment reconciliation'); return { skipped: true as const, queued: 0 }; }
  let queued = 0;
  for (const repo of (await db.query<any>('SELECT id, github_full_name FROM repositories WHERE github_full_name IS NOT NULL')).rows) {
    try {
      for (const d of await gh.listProductionDeployments(repo.github_full_name)) {
        if (!isProduction(d.environment)) continue;
        const s = await gh.latestStatus(repo.github_full_name, d.id);
        if (s?.state !== 'success') continue;
        if (await enqueue(db, { full_name: repo.github_full_name, deployment_id: d.id, sha: d.sha, environment: 'production', deployed_at: s.created_at, via: 'reconciliation' })) queued++;
      }
    } catch (e: any) { console.error(`[github] reconciliation failed for ${repo.github_full_name}: ${e.message}`); }
  }
  await processIntegrationOutbox(db, gh);
  return { skipped: false as const, queued };
}

const MAX_DIFF = 200_000, MAX_FILES = 50;
/**
 * Cache a GitHub commit (and optionally the files it touched, at that commit) in the evidence store. Everything is redacted
 * at ingest; line counts are preserved, so AI line references are validated against exactly what was stored, and the
 * investigator fences this content as untrusted data like any other evidence.
 */
export async function syncCommit(db: Db, gh: GitHub, repoId: string, fullName: string, sha: string, withFiles: boolean) {
  const have = (await db.query<any>('SELECT 1 FROM repo_commits WHERE repo_id=$1 AND sha=$2', [repoId, sha])).rows[0];
  const files = (await db.query<any>('SELECT count(*)::int n FROM repo_files WHERE repo_id=$1 AND sha=$2', [repoId, sha])).rows[0].n;
  if (have && (!withFiles || files > 0)) return { cached: true };
  const c = await gh.getCommit(fullName, sha);
  const R = (s: string) => redactSecrets(s).text;
  const diff = c.files.map((f) => `--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch ?? '(binary or too large)'}`).join('\n').slice(0, MAX_DIFF);
  await db.query('INSERT INTO repo_commits(repo_id,sha,parent_sha,message,author,committed_at,diff) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING', [repoId, sha, c.parent, R(c.message).slice(0, 5000), R(c.author).slice(0, 200), new Date(c.committed_at), R(diff)]);
  if (withFiles) {
    for (const f of c.files.filter((f) => f.status !== 'removed').slice(0, MAX_FILES)) {
      const content = await gh.getFileAt(fullName, sha, f.filename);
      if (content !== null) await db.query('INSERT INTO repo_files(repo_id,sha,path,content) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [repoId, sha, f.filename, R(content)]);
    }
  }
  return { cached: false };
}
