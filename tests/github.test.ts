import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { ctx, Ctx, IDS, propose, authorize } from './helpers.js';
import { FEATURE, FIX } from '../src/fixtures/northstar.js';
import { handleGithubWebhook, reconcileGithubDeployments, syncCommit } from '../src/github/deploys.js';
import type { GitHub, GhCommit, GhDeployment } from '../src/github/client.js';
import { createApp } from '../src/server/app.js';
import { config } from '../src/config.js';

const SECRET = 'gh-test-secret-not-real';
const FULL = 'kiln-labs/harbor-pine-checkout';
const fixture = (name: string, over: { sha?: string; at?: string } = {}) =>
  fs.readFileSync(`tests/fixtures/github/${name}.json`, 'utf8').replaceAll('__SHA__', over.sha ?? FEATURE.sha).replaceAll('__DEPLOYED_AT__', over.at ?? new Date(Date.now() + 60_000).toISOString());
const sig = (raw: string, secret = SECRET) => 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');

class FakeGitHub implements GitHub {
  deployments: GhDeployment[] = []; statuses = new Map<number, { state: string; created_at: string }>(); commits = new Map<string, GhCommit>(); files = new Map<string, string>();
  async getCommit(_f: string, sha: string) { const c = this.commits.get(sha); if (!c) throw new Error('commit not found on GitHub'); return c; }
  async getFileAt(_f: string, sha: string, path: string) { return this.files.get(`${sha}:${path}`) ?? null; }
  async listProductionDeployments() { return this.deployments; }
  async latestStatus(_f: string, id: number) { return this.statuses.get(id) ?? null; }
}

let c: Ctx, aid: string, gh: FakeGitHub, n = 0;
const send = (raw: string, event = 'deployment_status', opts: { delivery?: string; signature?: string } = {}) =>
  handleGithubWebhook(c.db, gh, SECRET, Buffer.from(raw), { event, delivery: opts.delivery ?? `0b9f1a2e-${String(++n).padStart(4, '0')}-11ef-9a1c-3f2d7c5b8e10`, signature: opts.signature ?? sig(raw) });
const status = async () => (await c.db.query<any>('SELECT status FROM agreements WHERE id=$1', [aid])).rows[0].status;
const count = async (sql: string, args: any[] = []) => (await c.db.query<any>(sql, args)).rows[0].n as number;

beforeEach(async () => {
  c = await ctx(); gh = new FakeGitHub();
  await c.db.query('UPDATE repositories SET github_full_name=$2 WHERE id=$1', [IDS.repo, FULL]);
  aid = await propose(c); await authorize(c, aid);
  expect(await status()).toBe('ACCEPTED');
});

describe('GitHub deploy webhook (recorded payloads)', () => {
  it('valid: a production success for the accepted commit activates the agreement', async () => {
    expect(await send(fixture('deployment_status.success.production'))).toMatchObject({ status: 'processed' });
    expect(await status()).toBe('ACTIVE');
    const d = (await c.db.query<any>('SELECT source, external_ref, commit_sha FROM deployments WHERE repo_id=$1', [IDS.repo])).rows;
    expect(d).toEqual([{ source: 'github', external_ref: 'github:1834291', commit_sha: FEATURE.sha }]);
    expect(await count(`SELECT count(*)::int n FROM integration_outbox WHERE status='DONE'`)).toBe(1);
  });

  it('bad signature: 400-class error and nothing is stored', async () => {
    const raw = fixture('deployment_status.success.production');
    await expect(send(raw, 'deployment_status', { signature: sig(raw, 'wrong-secret') })).rejects.toMatchObject({ status: 400 });
    await expect(send(raw, 'deployment_status', { signature: 'sha256=00' })).rejects.toMatchObject({ status: 400 });
    await expect(send(raw + ' ', 'deployment_status', { signature: sig(raw) })).rejects.toMatchObject({ status: 400 }); // body tampered
    expect(await count('SELECT count(*)::int n FROM github_webhook_events')).toBe(0);
    expect(await count('SELECT count(*)::int n FROM deployments')).toBe(0);
    expect(await status()).toBe('ACCEPTED');
  });

  it('duplicate: the same delivery twice, and a second delivery for the same deployment, record one deployment', async () => {
    const raw = fixture('deployment_status.success.production');
    expect(await send(raw, 'deployment_status', { delivery: 'aaaaaaaa-1111-2222-3333-444444444444' })).toMatchObject({ status: 'processed' });
    expect(await send(raw, 'deployment_status', { delivery: 'aaaaaaaa-1111-2222-3333-444444444444' })).toEqual({ status: 'duplicate' });
    expect(await send(raw, 'deployment_status', { delivery: 'bbbbbbbb-1111-2222-3333-444444444444' })).toMatchObject({ status: 'processed' });
    expect(await count('SELECT count(*)::int n FROM deployments')).toBe(1);
    expect(await count('SELECT count(*)::int n FROM integration_outbox')).toBe(1);
    expect(await count(`SELECT count(*)::int n FROM audit_log WHERE action='AGREEMENT_ACTIVATED' AND agreement_id=$1`, [aid])).toBe(1);
  });

  it('out-of-order: success first, then the creation event and an older in-progress status change nothing', async () => {
    await send(fixture('deployment_status.success.production'));
    expect(await send(fixture('deployment.created.production'), 'deployment')).toMatchObject({ status: 'ignored' });
    expect(await send(fixture('deployment_status.in_progress.production'))).toMatchObject({ status: 'ignored' });
    expect(await status()).toBe('ACTIVE');
    expect(await count('SELECT count(*)::int n FROM deployments')).toBe(1);
  });

  it('in order: creation and in-progress do nothing; success activates', async () => {
    await send(fixture('deployment.created.production'), 'deployment');
    await send(fixture('deployment_status.in_progress.production'));
    expect(await status()).toBe('ACCEPTED');
    await send(fixture('deployment_status.success.production'));
    expect(await status()).toBe('ACTIVE');
  });

  it('staging is ignored', async () => {
    expect(await send(fixture('deployment_status.success.staging'))).toMatchObject({ status: 'ignored', note: expect.stringMatching(/staging/) });
    expect(await status()).toBe('ACCEPTED');
    expect(await count('SELECT count(*)::int n FROM deployments')).toBe(0);
  });

  it('wrong commit is ignored (audited), even in production', async () => {
    await send(fixture('deployment_status.success.production', { sha: FIX.sha }));
    expect(await status()).toBe('ACCEPTED');
    expect(await count('SELECT count(*)::int n FROM deployments')).toBe(0);
    expect(await count(`SELECT count(*)::int n FROM integration_outbox WHERE status='IGNORED'`)).toBe(1);
    expect(await count(`SELECT count(*)::int n FROM audit_log WHERE action='GITHUB_DEPLOYMENT_IGNORED'`)).toBe(1);
  });

  it('a repository that is not connected (demo spaces keep fixtures) is ignored', async () => {
    await c.db.query('UPDATE repositories SET github_full_name=NULL WHERE id=$1', [IDS.repo]);
    await send(fixture('deployment_status.success.production'));
    expect(await status()).toBe('ACCEPTED');
    expect((await c.db.query<any>('SELECT last_error FROM integration_outbox')).rows[0].last_error).toMatch(/not connected/);
  });

  it('ping and unrelated events are acknowledged and ignored', async () => {
    expect(await send(fixture('ping'), 'ping')).toMatchObject({ status: 'ignored' });
  });
});

describe('daily reconciliation', () => {
  it('queues a missed production deployment through the outbox, once', async () => {
    gh.deployments = [{ id: 77, sha: FEATURE.sha, environment: 'production', created_at: new Date().toISOString() }, { id: 78, sha: FEATURE.sha, environment: 'staging', created_at: new Date().toISOString() }];
    gh.statuses.set(77, { state: 'success', created_at: new Date(Date.now() + 60_000).toISOString() });
    gh.statuses.set(78, { state: 'success', created_at: new Date(Date.now() + 60_000).toISOString() });
    expect(await reconcileGithubDeployments(c.db, gh)).toEqual({ skipped: false, queued: 1 });
    expect(await status()).toBe('ACTIVE');
    expect(await reconcileGithubDeployments(c.db, gh)).toEqual({ skipped: false, queued: 0 });
    expect(await count('SELECT count(*)::int n FROM deployments')).toBe(1);
  });
  it('skips with a log line when GITHUB_TOKEN is missing', async () => {
    expect(await reconcileGithubDeployments(c.db, null)).toEqual({ skipped: true, queued: 0 });
  });
});

describe('GitHub evidence', () => {
  it('caches commit and files redacted, with line numbers preserved', async () => {
    const sha = 'e'.repeat(40);
    const content = ['export const cfg = {', "  stripe: 'sk_live_ABCDEFGH12345678',", '  region: "eu",', '};'].join('\n');
    gh.commits.set(sha, { sha, parent: FEATURE.sha, message: 'chore: config (token=ghp_ABCDEFGHIJKLMNOPQRSTUVWX123)', author: 'dev', committed_at: '2026-12-02T10:00:00Z', files: [{ filename: 'src/cfg.ts', status: 'modified', patch: "+  stripe: 'sk_live_ABCDEFGH12345678'," }] });
    gh.files.set(`${sha}:src/cfg.ts`, content);
    await syncCommit(c.db, gh, IDS.repo, FULL, sha, true);
    const commit = (await c.db.query<any>('SELECT message, diff FROM repo_commits WHERE repo_id=$1 AND sha=$2', [IDS.repo, sha])).rows[0];
    const file = (await c.db.query<any>('SELECT content FROM repo_files WHERE repo_id=$1 AND sha=$2 AND path=$3', [IDS.repo, sha, 'src/cfg.ts'])).rows[0];
    for (const t of [commit.message, commit.diff, file.content]) { expect(t).not.toMatch(/sk_live_|ghp_/); }
    expect(file.content.split('\n').length).toBe(4);
    expect(file.content).toMatch(/REDACTED/);
  });
});

describe('HTTP route', () => {
  it('503 until configured; then verifies the signature on the raw body', async () => {
    const prev = config.githubWebhookSecret;
    const app = createApp({ db: c.db, stripe: c.stripe, llm: null, github: gh });
    const srv: Server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const url = `http://127.0.0.1:${(srv.address() as any).port}/api/github/webhook`;
    const raw = fixture('deployment_status.success.production');
    const post = (signature: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'deployment_status', 'x-github-delivery': 'cccccccc-1111-2222-3333-444444444444', 'x-hub-signature-256': signature }, body: raw });
    try {
      config.githubWebhookSecret = '';
      expect((await post(sig(raw))).status).toBe(503);
      config.githubWebhookSecret = SECRET;
      expect((await post('sha256=deadbeef')).status).toBe(400);
      const ok = await post(sig(raw)); expect(ok.status).toBe(200); expect(await ok.json()).toMatchObject({ received: true, status: 'processed' });
      expect(await status()).toBe('ACTIVE');
    } finally { config.githubWebhookSecret = prev; srv.close(); }
  });
});
