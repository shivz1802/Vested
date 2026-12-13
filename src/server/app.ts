import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import { config } from '../config.js';
import { HttpError, Principal, loadPrincipal, getAgreementFor, partyOf, effectiveTerms } from '../services/common.js';
import { createAgreement, amendAgreement, acceptAgreement } from '../services/agreements.js';
import { closeAndCharge, closeStatus, voteUnknownDay } from '../services/close.js';
import { startCheckout, startPaymentRecovery, invoicePreview, reconcile, processOutbox } from '../services/billing.js';
import { handleWebhook } from '../services/webhooks.js';
import { submitReview, agreementNow, escalateStaleReviews } from '../services/reviews.js';
import { agreementTotals, runAccrual } from '../services/accrual.js';
import { investigate } from '../ai/investigator.js';
import type { Llm } from '../ai/llm.js';
import { StripeApiError, type StripeGateway } from '../stripe/gateway.js';
import { demoAdvance, demoDeploy, demoFixDeployed } from '../services/demo.js';
import { seedBase, seedVisit, isVisitorUser, PERSONAS, DEMO_TERMS } from '../seed.js';
import { designatedIds, primaryIds, backupIds, withHandoffs, HANDOFF_BUSINESS_DAYS } from '../domain/adjudication.js';
import { redactDeep } from '../ai/redact.js';
import { CURRENCIES } from '../domain/pricing.js';
import { sessionCookies, clearCookies, readSession, csrfOk, type Session } from './session.js';
import type { EmailTransport } from '../notify/email.js';
import type { GitHub } from '../github/client.js';
import { FULL_NAME } from '../github/client.js';
import { handleGithubWebhook, syncCommit } from '../github/deploys.js';
import { SLACK_URL } from '../notify/slack.js';
import { sha256, newId, audit } from '../services/common.js';

export interface Deps { db: Db; stripe: StripeGateway; llm: Llm | null; email?: EmailTransport | null; github?: GitHub | null }
declare module 'express-serve-static-core' { interface Request { principal?: Principal; session?: Session } }
export const MAGIC_LINK_TTL_MS = 15 * 60_000;

// ---- tiny in-memory rate limiter ----
const hits = new Map<string, { n: number; t: number }>();
const limit = (name: string, max: number, windowMs: number) => (req: Request, _res: Response, next: NextFunction) => {
  const k = `${name}:${req.ip}`; const now = Date.now(); const h = hits.get(k);
  if (!h || now - h.t > windowMs) { hits.set(k, { n: 1, t: now }); return next(); }
  if (++h.n > max) return next(new HttpError(429, 'rate limit exceeded', 'rate_limited'));
  next();
};
export const resetRateLimits = () => hits.clear();

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => fn(req, res).then((r) => { if (r !== undefined && !res.headersSent) res.json(r); }).catch(next);
const param = (req: Request, k: string) => String(req.params[k]);

export function createApp(deps: Deps) {
  const { db, stripe } = deps;
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Stripe webhook: RAW body, before any JSON parsing. Signature is verified inside handleWebhook.
  app.post(['/api/stripe/webhook', '/api/webhooks/stripe'], limit('wh', 600, 60_000), express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    try { const r = await handleWebhook(db, stripe, req.body as Buffer, req.headers['stripe-signature'] as string | undefined); res.json({ received: true, ...r }); }
    catch (e: any) {
      const sigFail = /signature|payload|timestamp|No signatures|missing signature/i.test(String(e?.message));
      res.status(sigFail ? 400 : 500).json({ error: sigFail ? 'invalid signature' : 'processing failed, will retry' });
    }
  });

  // GitHub deploy signal: RAW body too (the HMAC covers the exact bytes). Off (503) until GITHUB_WEBHOOK_SECRET is set.
  app.post('/api/github/webhook', limit('ghwh', 600, 60_000), express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    if (!config.githubWebhookSecret) return res.status(503).json({ error: 'GitHub integration is not configured' });
    try {
      const r = await handleGithubWebhook(db, deps.github ?? null, config.githubWebhookSecret, req.body as Buffer, { signature: req.header('x-hub-signature-256'), event: req.header('x-github-event'), delivery: req.header('x-github-delivery') });
      res.json({ received: true, ...r });
    } catch (e: any) { res.status(e?.status === 400 ? 400 : 500).json({ error: e?.status === 400 ? String(e.message) : 'processing failed, will retry' }); }
  });

  app.use(express.json({ limit: '100kb' }));
  app.use((req, _res, next) => { if (req.method !== 'GET' && !req.is('application/json')) return next(new HttpError(415, 'application/json required')); next(); });
  app.use(limit('api', 300, 60_000));

  app.use('/api', async (req, _res, next) => {
    try {
      const s = readSession(req);
      if (s) { req.session = s; req.principal = (await loadPrincipal(db, s.u)) ?? undefined; }
      // CSRF: every state-changing request made with a session must echo the session's CSRF token in a header.
      if (s && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !csrfOk(req, s)) return next(new HttpError(403, 'missing or invalid CSRF token; reload the page', 'csrf'));
      next();
    } catch (e) { next(e); }
  });
  const need = (req: Request) => { if (!req.principal) throw new HttpError(401, 'sign in required'); return req.principal; };
  const demoOnly = (_req: Request, _res: Response, next: NextFunction) => (config.demoMode ? next() : next(new HttpError(404, 'not found')));
  // Demo powers ("Viewing as", simulated clock, persona switching) need DEMO_MODE *and* a demo session. A real sign-in never gets them.
  const demoSession = (req: Request, _res: Response, next: NextFunction) => (!config.demoMode ? next(new HttpError(404, 'not found')) : req.session?.demo ? next() : next(new HttpError(403, 'only available inside a demo session', 'not_demo')));
  const isDemoIdentity = (userId: string) => isVisitorUser(userId) || PERSONAS.some((x) => x.id === userId);
  // Real sign-in: on with an email provider; in development without one, links are printed to the server console instead.
  const emailLogin = !!deps.email || process.env.NODE_ENV !== 'production';
  const setSession = (res: Response, userId: string, demo: boolean) => res.setHeader('Set-Cookie', sessionCookies(userId, demo));

  app.get('/api/config', (_req, res) => res.json({ demo_mode: config.demoMode, stripe_configured: !!config.stripeSecretKey, ai_configured: !!deps.llm, ai_model: deps.llm?.model ?? null, currencies: CURRENCIES, personas: config.demoMode ? PERSONAS : [], email_login: emailLogin }));
  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  app.post('/api/auth/demo-login', demoOnly, limit('login', 30, 60_000), wrap(async (req, res) => {
    const { email } = z.object({ email: z.string().email() }).parse(req.body);
    const persona = PERSONAS.find((x) => x.email === email); // seeded demo personas only: never a real account
    if (!persona) throw new HttpError(401, 'unknown demo user');
    setSession(res, persona.id, true);
    return { ok: true };
  }));

  // ---------- email magic link (real sign-in) ----------
  app.post('/api/auth/magic-link', limit('magic', 5, 60_000), wrap(async (req) => {
    if (!emailLogin) throw new HttpError(503, 'email sign-in is not configured on this deployment; use the demo', 'email_disabled');
    const { email } = z.object({ email: z.string().email().max(254) }).parse(req.body);
    const u = (await db.query<any>(`SELECT u.id, u.email FROM users u WHERE lower(u.email)=lower($1) AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=u.id AND m.revoked_at IS NULL)`, [email])).rows[0];
    // Same answer whether or not the account exists (no account enumeration). Demo identities cannot sign in by email.
    if (u && !isVisitorUser(u.id)) {
      const token = crypto.randomBytes(32).toString('base64url');
      await db.query('INSERT INTO auth_tokens(token_hash,user_id,expires_at) VALUES ($1,$2,$3)', [sha256(token), u.id, new Date(Date.now() + MAGIC_LINK_TTL_MS)]);
      const link = `${config.publicUrl}/#/login?token=${token}`;
      if (deps.email) await deps.email.send({ to: u.email, subject: 'Your Vested sign-in link', text: `Sign in to Vested (valid for 15 minutes, one use):\n\n${link}\n\nIf you did not ask for this, ignore this email.` });
      else console.log(`[auth] dev magic link for ${u.email}: ${link}`);
    }
    return { ok: true };
  }));
  app.post('/api/auth/verify', limit('verify', 20, 60_000), wrap(async (req, res) => {
    const { token } = z.object({ token: z.string().min(20).max(200) }).parse(req.body);
    // Atomic single use: the UPDATE succeeds once, and only before expiry.
    const r = (await db.query<any>('UPDATE auth_tokens SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at > now() RETURNING user_id', [sha256(token)])).rows[0];
    if (!r) throw new HttpError(401, 'this sign-in link is invalid, expired or already used', 'bad_token');
    setSession(res, r.user_id, false);
    await audit(db, r.user_id, 'SIGNED_IN', 'user', r.user_id, null, { method: 'magic_link' });
    return { ok: true };
  }));
  app.post('/api/auth/logout', (_req, res) => { res.setHeader('Set-Cookie', clearCookies()); res.json({ ok: true }); });
  app.get('/api/me', wrap(async (req) => { const p = need(req); const orgs = (await db.query<any>('SELECT id,name,kind FROM organizations WHERE id = ANY($1::text[])', [p.memberships.map((m) => m.org_id)])).rows; return { user: { id: p.userId, name: p.name, email: p.email }, memberships: p.memberships, orgs, demo_session: !!req.session?.demo, demo_visitor: config.demoMode && !!req.session?.demo && isVisitorUser(p.userId) }; }));

  // ---------- notification channels (each org picks; admins of that org only) ----------
  const orgAdmin = (req: Request) => {
    const p = need(req); const orgId = param(req, 'id');
    const m = p.memberships.find((x) => x.org_id === orgId);
    if (!m) throw new HttpError(404, 'organization not found');
    if (m.role !== 'admin') throw new HttpError(403, 'only an admin of this organization can change notifications');
    return { p, orgId };
  };
  const showSettings = async (orgId: string) => {
    const r = (await db.query<any>('SELECT in_app, email, slack, slack_webhook_url FROM notification_settings WHERE org_id=$1', [orgId])).rows[0] ?? { in_app: true, email: false, slack: false, slack_webhook_url: null };
    return { in_app: r.in_app, email: r.email, slack: r.slack, slack_webhook_configured: !!r.slack_webhook_url || !!process.env.SLACK_WEBHOOK_URL, email_available: !!deps.email };
  };
  app.get('/api/orgs/:id/notification-settings', wrap(async (req) => showSettings(orgAdmin(req).orgId)));
  app.put('/api/orgs/:id/notification-settings', wrap(async (req) => {
    const { p, orgId } = orgAdmin(req);
    const b = z.object({ in_app: z.boolean().optional(), email: z.boolean().optional(), slack: z.boolean().optional(),
      slack_webhook_url: z.string().regex(SLACK_URL, 'must be a https://hooks.slack.com/services/... URL').nullable().optional() }).strict().parse(req.body);
    const cur = (await db.query<any>('SELECT * FROM notification_settings WHERE org_id=$1', [orgId])).rows[0] ?? { in_app: true, email: false, slack: false, slack_webhook_url: null };
    const next = { in_app: b.in_app ?? cur.in_app, email: b.email ?? cur.email, slack: b.slack ?? cur.slack, url: b.slack_webhook_url === undefined ? cur.slack_webhook_url : b.slack_webhook_url };
    await db.query(`INSERT INTO notification_settings(org_id,in_app,email,slack,slack_webhook_url,updated_at) VALUES ($1,$2,$3,$4,$5,now())
      ON CONFLICT (org_id) DO UPDATE SET in_app=$2, email=$3, slack=$4, slack_webhook_url=$5, updated_at=now()`, [orgId, next.in_app, next.email, next.slack, next.url]);
    await audit(db, p.userId, 'NOTIFICATION_SETTINGS_CHANGED', 'organization', orgId, null, { in_app: next.in_app, email: next.email, slack: next.slack, slack_webhook_set: !!next.url });
    return showSettings(orgId);
  }));

  // ---------- directory (for agreement creation; agency admins only) ----------
  app.get('/api/directory', wrap(async (req) => {
    const p = need(req); const m = p.memberships.find((x) => x.kind === 'agency' && x.role === 'admin'); if (!m) throw new HttpError(403, 'agency admin only');
    return {
      clients: (await db.query<any>(`SELECT id,name,country,payment_health FROM organizations WHERE kind='client'`)).rows,
      repositories: (await db.query<any>(`SELECT r.id,r.name,r.default_branch,r.github_full_name,(SELECT json_agg(json_build_object('sha',c.sha,'message',c.message,'committed_at',c.committed_at) ORDER BY c.committed_at) FROM repo_commits c WHERE c.repo_id=r.id) commits FROM repositories r WHERE r.org_id=$1`, [m.org_id])).rows,
      reviewers: (await db.query<any>(`SELECT u.id,u.name,m.role,o.name org,o.kind FROM memberships m JOIN users u ON u.id=m.user_id JOIN organizations o ON o.id=m.org_id WHERE m.revoked_at IS NULL AND m.role IN ('tech_lead','reviewer') AND (o.id=$1 OR o.kind IN ('client','independent'))`, [m.org_id])).rows,
      demo_terms: config.demoMode ? DEMO_TERMS() : null,
    };
  }));

  // ---------- agreements ----------
  app.get('/api/agreements', wrap(async (req) => {
    const p = need(req); const orgs = p.memberships.map((m) => m.org_id);
    const rows = (await db.query<any>(`SELECT a.*, c.pr_ref, c.title, ao.name agency_name, co.name client_name, v.terms FROM agreements a JOIN code_changes c ON c.id=a.change_id JOIN organizations ao ON ao.id=a.agency_org_id JOIN organizations co ON co.id=a.client_org_id JOIN agreement_versions v ON v.agreement_id=a.id AND v.version=a.current_version
      WHERE a.agency_org_id = ANY($1::text[]) OR a.client_org_id = ANY($1::text[]) OR v.terms->'reviewers'->>'reviewer_user_id'=$2 OR v.terms->'reviewers'->'tech_lead_user_ids' @> to_jsonb($2::text) OR v.terms->'reviewers'->>'backup_reviewer_user_id'=$2 OR v.terms->'reviewers'->'backup_user_ids' @> to_jsonb($2::text) ORDER BY a.created_at DESC`, [orgs, p.userId])).rows;
    const out = [];
    for (const a of rows) {
      const t = await agreementTotals(db, a.id);
      const open = (await db.query<any>(`SELECT count(*)::int n FROM incident_agreements ia JOIN incidents i ON i.id=ia.incident_id WHERE ia.agreement_id=$1 AND ia.review_status IN ('PENDING_REVIEW','UNRESOLVED')`, [a.id])).rows[0].n;
      out.push({ id: a.id, title: a.title, pr_ref: a.pr_ref, status: a.status, payment_status: a.payment_status, agency_name: a.agency_name, client_name: a.client_name, max_fee_cents: a.terms.max_fee_cents, currency: a.terms.currency ?? 'USD', activated_at: a.activated_at, final_payment: a.final_payment, final_invoice_id: a.final_invoice_id, final_amount_cents: a.final_amount_cents, sim_now: a.sim_now, ...t, open_incidents: open });
    }
    return out;
  }));

  app.post('/api/agreements', wrap(async (req) => {
    const p = need(req);
    // GitHub-connected repository: fetch the accepted commit from GitHub into the evidence store first (redacted at ingest).
    const b = z.object({ repository_id: z.string(), accepted_commit_sha: z.string().regex(/^[0-9a-f]{40}$/) }).safeParse(req.body);
    const agencyOrgs = p.memberships.filter((m) => m.kind === 'agency' && m.role === 'admin').map((m) => m.org_id);
    if (b.success && deps.github) {
      const repo = (await db.query<any>('SELECT id, github_full_name FROM repositories WHERE id=$1 AND org_id = ANY($2::text[]) AND github_full_name IS NOT NULL', [b.data.repository_id, agencyOrgs])).rows[0];
      if (repo) await syncCommit(db, deps.github, repo.id, repo.github_full_name, b.data.accepted_commit_sha, false).catch(() => { throw new HttpError(422, 'accepted commit was not found in the GitHub repository'); });
    }
    return createAgreement(db, p, req.body);
  }));
  // Connect a GitHub repository (agency admin). Deployments then arrive through /api/github/webhook.
  app.post('/api/repositories', wrap(async (req) => {
    const p = need(req); const m = p.memberships.find((x) => x.kind === 'agency' && x.role === 'admin'); if (!m) throw new HttpError(403, 'agency admin only');
    const { full_name, default_branch } = z.object({ full_name: z.string().regex(FULL_NAME, 'expected owner/name'), default_branch: z.string().min(1).max(100).default('main') }).parse(req.body);
    const taken = (await db.query<any>('SELECT 1 FROM repositories WHERE lower(github_full_name)=lower($1)', [full_name])).rows[0];
    if (taken) throw new HttpError(409, 'this GitHub repository is already connected');
    const id = newId('repo');
    await db.query('INSERT INTO repositories(id,org_id,name,url,default_branch,github_full_name) VALUES ($1,$2,$3,$4,$5,$6)', [id, m.org_id, full_name, `https://github.com/${full_name}`, default_branch, full_name]);
    await audit(db, p.userId, 'REPOSITORY_CONNECTED', 'repository', id, null, { full_name });
    return { id, full_name };
  }));
  app.post('/api/agreements/:id/amend', wrap(async (req) => amendAgreement(db, need(req), param(req, 'id'), req.body)));
  app.post('/api/agreements/:id/accept', wrap(async (req) => { const { version } = z.object({ version: z.number().int().positive() }).parse(req.body); return acceptAgreement(db, need(req), param(req, 'id'), version); }));
  app.post('/api/agreements/:id/checkout', wrap(async (req) => startCheckout(db, stripe, need(req), param(req, 'id'), { testClock: false })));
  app.post('/api/agreements/:id/payment-recovery', wrap(async (req) => startPaymentRecovery(db, stripe, need(req), param(req, 'id'))));
  app.get('/api/agreements/:id/invoice-preview', wrap(async (req) => invoicePreview(db, stripe, need(req), param(req, 'id'))));

  app.get('/api/agreements/:id', wrap(async (req) => {
    const p = need(req); let a = await getAgreementFor(db, p, param(req, 'id'));
    if (await escalateStaleReviews(db, a.id)) a = await getAgreementFor(db, p, a.id); // lazy deadlines: hand-offs and escalation
    const { terms, version } = await effectiveTerms(db, a.id);
    const versions = (await db.query<any>('SELECT version, terms, terms_hash, created_at FROM agreement_versions WHERE agreement_id=$1 ORDER BY version', [a.id])).rows;
    const acceptances = (await db.query<any>('SELECT ac.version, ac.party, ac.accepted_at, ac.terms_hash, u.name FROM agreement_acceptances ac JOIN users u ON u.id=ac.user_id WHERE ac.agreement_id=$1 ORDER BY ac.accepted_at', [a.id])).rows;
    const days = (await db.query<any>('SELECT day_index, window_start, window_end, amount_cents, state, state_reason, health FROM contract_days WHERE agreement_id=$1 ORDER BY day_index', [a.id])).rows;
    const totals = await agreementTotals(db, a.id);
    const incidents = (await db.query<any>(`SELECT i.id,i.ref,i.title,i.severity,i.service,i.status,i.started_at,i.detected_at,i.resolved_at,ia.review_status FROM incident_agreements ia JOIN incidents i ON i.id=ia.incident_id WHERE ia.agreement_id=$1 ORDER BY i.detected_at`, [a.id])).rows;
    const names = (await db.query<any>('SELECT id,name FROM users WHERE id = ANY($1::text[])', [designatedIds(terms.reviewers)])).rows;
    const customer = (await db.query<any>('SELECT id,test_clock_id FROM stripe_customers WHERE agreement_id=$1', [a.id])).rows[0] ?? null;
    const sub = (await db.query<any>('SELECT id,status,current_period_end FROM stripe_subscriptions WHERE agreement_id=$1', [a.id])).rows[0] ?? null;
    const invoices = (await db.query<any>('SELECT id,status,amount_due,amount_paid,period_start,period_end,ledger_total_cents,reconciled FROM stripe_invoices WHERE agreement_id=$1 ORDER BY updated_at', [a.id])).rows;
    const ledger = (await db.query<any>(`SELECT l.entry_type, l.amount_cents, l.generation, l.earned_for_day, l.created_at, d.day_index, o.status outbox_status, o.kind outbox_kind, o.last_error, m.identifier, m.status meter_status FROM billing_ledger l JOIN contract_days d ON d.id=l.contract_day_id LEFT JOIN transactional_outbox o ON o.ledger_id=l.id LEFT JOIN stripe_meter_events m ON m.ledger_id=l.id WHERE l.agreement_id=$1 ORDER BY l.created_at, d.day_index`, [a.id])).rows;
    const audit = (await db.query<any>('SELECT id,at,actor,action,entity_type,entity_id,details FROM audit_log WHERE agreement_id=$1 ORDER BY id DESC LIMIT 150', [a.id])).rows;
    const notifications = (await db.query<any>('SELECT kind,message,created_at FROM notifications WHERE agreement_id=$1 AND org_id = ANY($2::text[]) ORDER BY created_at DESC', [a.id, p.memberships.map((m) => m.org_id)])).rows;
    const pending_checkout = (await db.query<any>(`SELECT url FROM checkout_sessions WHERE agreement_id=$1 AND status='OPEN' AND kind='subscription' ORDER BY created_at DESC LIMIT 1`, [a.id])).rows[0] ?? null;
    return {
      agreement: { id: a.id, status: a.status, payment_status: a.payment_status, current_version: a.current_version, activated_at: a.activated_at, sim_now: a.sim_now, now: agreementNow(a), demo_mode: config.demoMode && !!req.session?.demo },
      my_party: partyOf(p, a), i_am_reviewer: designatedIds(terms.reviewers).includes(p.userId), my_user_id: p.userId,
      terms, effective_version: version, versions: versions.map((v) => ({ version: v.version, terms_hash: v.terms_hash, created_at: v.created_at, terms: v.terms })), acceptances, days, totals, incidents,
      reviewers: names, billing: { customer: customer && { id: customer.id, test_clock: !!customer.test_clock_id }, subscription: sub, invoices, ledger, reconciliation: await reconcile(db, stripe, a.id).catch(() => null), pending_checkout_url: pending_checkout?.url ?? null }, audit, notifications,
    };
  }));

  // ---------- incidents ----------
  async function visibleIncident(p: Principal, id: string) {
    const inc = (await db.query<any>('SELECT * FROM incidents WHERE id=$1', [id])).rows[0];
    if (!inc) throw new HttpError(404, 'incident not found');
    const links = (await db.query<any>('SELECT ia.*, v.terms FROM incident_agreements ia JOIN agreements a ON a.id=ia.agreement_id JOIN agreement_versions v ON v.agreement_id=a.id AND v.version=a.current_version WHERE ia.incident_id=$1', [id])).rows;
    const orgIds = p.memberships.map((m) => m.org_id);
    const ags = (await db.query<any>('SELECT * FROM agreements WHERE id = ANY($1::text[])', [links.map((l: any) => l.agreement_id)])).rows;
    const ok = orgIds.includes(inc.org_id) || ags.some((a: any) => orgIds.includes(a.client_org_id)) || links.some((l: any) => designatedIds(l.terms.reviewers).includes(p.userId));
    if (!ok) throw new HttpError(404, 'incident not found'); // never reveal existence across tenants
    return { inc, links, ags };
  }
  app.get('/api/incidents/:id', wrap(async (req) => {
    const p = need(req); let { inc, links, ags } = await visibleIncident(p, param(req, 'id'));
    let swept = 0; for (const l of links) swept += (await escalateStaleReviews(db, l.agreement_id)) as number;
    if (swept) ({ inc, links, ags } = await visibleIncident(p, param(req, 'id')));
    const evidence = (await db.query<any>('SELECT kind, ref_key, payload FROM incident_evidence WHERE incident_id=$1 ORDER BY kind, ref_key', [inc.id])).rows;
    const investigations = (await db.query<any>('SELECT id,status,model,report,validation,error,created_at FROM ai_investigations WHERE incident_id=$1 ORDER BY created_at DESC', [inc.id])).rows;
    const decisions = (await db.query<any>('SELECT d.agreement_id, d.outcome, d.note, d.created_at, u.name, u.id user_id FROM review_decisions d JOIN users u ON u.id=d.reviewer_user_id WHERE d.incident_id=$1 ORDER BY d.created_at', [inc.id])).rows;
    const mine = [];
    for (const l of links) {
      const a = ags.find((x: any) => x.id === l.agreement_id);
      const names = (await db.query<any>('SELECT id,name FROM users WHERE id = ANY($1::text[])', [designatedIds(l.terms.reviewers)])).rows;
      const days = (await db.query<any>(`SELECT day_index,state,amount_cents FROM contract_days WHERE agreement_id=$1 AND window_start < COALESCE($3::timestamptz, 'infinity') AND window_end > $2 ORDER BY day_index`, [l.agreement_id, inc.started_at, inc.resolved_at])).rows;
      const handoffs = (await db.query<any>('SELECT primary_user_id, backup_user_id, deadline, created_at FROM reviewer_handoffs WHERE incident_id=$1 AND agreement_id=$2 ORDER BY created_at', [inc.id, l.agreement_id])).rows;
      const seats = primaryIds(withHandoffs(l.terms.reviewers, new Set(handoffs.map((h: any) => h.primary_user_id))));
      mine.push({ agreement_id: l.agreement_id, review_status: l.review_status, reviewer_mode: l.terms.reviewers.mode, required_approvals: l.terms.reviewers.mode === 'DUAL_TECH_LEADS' ? 2 : 1, designated: names, primaries: primaryIds(l.terms.reviewers), backups: backupIds(l.terms.reviewers), seats, handoffs, handoff_business_days: HANDOFF_BUSINESS_DAYS, i_can_review: seats.includes(p.userId), affected_days: days, covered_defect_definition: l.terms.covered_defect_definition, exclusions: l.terms.exclusions, currency: l.terms.currency ?? 'USD', change_pr: a?.change_id });
    }
    return redactDeep({ incident: inc, agreements: mine, evidence: evidence.filter((e: any) => e.kind !== 'commit'), commits: evidence.filter((e: any) => e.kind === 'commit').map((e: any) => e.payload), investigations: investigations.map((i: any) => ({ ...i, report: i.status === 'VALIDATED' ? i.report : null })), decisions, can_investigate: p.memberships.some((m) => m.org_id === inc.org_id) });
  }));
  app.get('/api/incidents/:id/source', wrap(async (req) => {
    const p = need(req); const { inc } = await visibleIncident(p, param(req, 'id'));
    const { sha, path: file } = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), path: z.string().min(1).max(300) }).parse(req.query);
    const has = (await db.query<any>(`SELECT 1 FROM incident_evidence WHERE incident_id=$1 AND kind='commit' AND ref_key=$2`, [inc.id, sha])).rows[0];
    const f = has && (await db.query<any>('SELECT content FROM repo_files WHERE repo_id=$1 AND sha=$2 AND path=$3', [inc.repo_id, sha, file])).rows[0];
    if (!f) throw new HttpError(404, 'file not part of this incident');
    return { sha, path: file, lines: (f.content as string).split('\n') };
  }));
  app.get('/api/incidents/:id/diff/:sha', wrap(async (req) => {
    const p = need(req); const { inc } = await visibleIncident(p, param(req, 'id'));
    const c = (await db.query<any>(`SELECT c.diff, c.message FROM repo_commits c JOIN incident_evidence e ON e.incident_id=$1 AND e.kind='commit' AND e.ref_key=c.sha WHERE c.repo_id=$2 AND c.sha=$3`, [inc.id, inc.repo_id, param(req, 'sha')])).rows[0];
    if (!c) throw new HttpError(404, 'commit not part of this incident'); return c;
  }));
  app.post('/api/incidents/:id/investigate', limit('ai', 12, 60_000), wrap(async (req) => {
    const p = need(req); const { inc } = await visibleIncident(p, param(req, 'id'));
    if (!p.memberships.some((m) => m.org_id === inc.org_id)) throw new HttpError(403, 'only the owning agency can run investigations');
    if (!deps.llm) throw new HttpError(503, 'AI investigator is not configured (set LLM_API_KEY for Gemini, or ANTHROPIC_API_KEY)');
    return investigate(db, deps.llm, inc.id, p.userId);
  }));
  app.post('/api/incidents/:id/review', wrap(async (req) => {
    const p = need(req); await visibleIncident(p, param(req, 'id'));
    const b = z.object({ agreement_id: z.string(), outcome: z.enum(['CONFIRMED_COVERED_DEFECT', 'NOT_COVERED', 'UNRESOLVED']), note: z.string().max(2000).optional() }).parse(req.body);
    return submitReview(db, p, { incidentId: param(req, 'id'), agreementId: b.agreement_id, outcome: b.outcome, note: b.note });
  }));

  // ---------- DEMO MODE controls (never enabled in a real deployment) ----------
  const inAgreement = async (req: Request) => {
    const p = need(req); const a = await getAgreementFor(db, p, param(req, 'id'));
    if (!p.memberships.some((m) => m.org_id === a.agency_org_id || m.org_id === a.client_org_id)) throw new HttpError(403, 'only the agency or the client can use these controls');
    return { p, a };
  };
  app.post('/api/demo/:id/deploy', demoSession, wrap(async (req) => { const { a } = await inAgreement(req); return demoDeploy(db, a.id); }));
  app.post('/api/demo/:id/advance', demoSession, wrap(async (req) => { const { a } = await inAgreement(req); const b = z.object({ through_day: z.number().int().min(1).max(30).optional(), by: z.number().int().min(1).max(30).optional(), at_day_start: z.boolean().optional() }).parse(req.body); if (!b.through_day && !b.by) throw new HttpError(422, 'through_day or by required'); const r = await demoAdvance(db, a.id, b.through_day ?? 1, { autoFix: false, by: b.by, atDayStart: b.at_day_start }); for (let i = 0; i < 4; i++) await processOutbox(db, stripe).catch(() => {}); return r; }));
  app.post('/api/demo/:id/fix-deployed', demoSession, wrap(async (req) => { const { a } = await inAgreement(req); const r = await demoFixDeployed(db, a.id); for (let i = 0; i < 4; i++) await processOutbox(db, stripe).catch(() => {}); return r; }));
  app.post('/api/demo/:id/process-outbox', demoSession, wrap(async (req) => { const { a } = await inAgreement(req); return processOutbox(db, stripe); }));
  // V2 "Start demo": every visitor gets their own tenants, users, agreement (and, at checkout, their own Stripe customer).
  app.post('/api/demo/start', demoOnly, limit('start', 20, 60_000), wrap(async (req, res) => {
    const { currency } = z.object({ currency: z.enum(CURRENCIES).default('USD') }).parse(req.body ?? {});
    const sfx = crypto.randomBytes(4).toString('hex');
    const ids = await seedVisit(db, sfx);
    const ada = (await loadPrincipal(db, ids.ada))!, priya = (await loadPrincipal(db, ids.priya))!;
    const { id } = await createAgreement(db, ada, { ...DEMO_TERMS(), currency, health_criteria: { ...DEMO_TERMS().health_criteria, grace_hours: 24 }, client_org_id: ids.client, repository_id: ids.repo, reviewers: { mode: 'DUAL_TECH_LEADS', tech_lead_user_ids: [ids.grace, ids.marcus], backup_user_ids: [ids.kofi, ids.lena] } });
    await acceptAgreement(db, ada, id, 1); await acceptAgreement(db, priya, id, 1);
    setSession(res, ids.priya, true);
    return { agreement_id: id };
  }));
  // "Viewing as": switch among the people of THIS agreement only (demo interaction, not authentication).
  app.get('/api/demo/:id/people', demoSession, wrap(async (req) => {
    const { a } = await inAgreement(req);
    return (await db.query<any>(`SELECT u.id, u.name FROM users u JOIN memberships m ON m.user_id=u.id WHERE m.org_id IN ($1,$2) AND m.revoked_at IS NULL ORDER BY u.name`, [a.agency_org_id, a.client_org_id])).rows;
  }));
  app.post('/api/demo/:id/view-as', demoSession, wrap(async (req, res) => {
    const { a } = await inAgreement(req); const { user_id } = z.object({ user_id: z.string() }).parse(req.body);
    const ok = (await db.query<any>(`SELECT 1 FROM memberships WHERE user_id=$1 AND org_id IN ($2,$3) AND revoked_at IS NULL`, [user_id, a.agency_org_id, a.client_org_id])).rows[0];
    if (!ok || !isDemoIdentity(user_id)) throw new HttpError(403, 'that person is not part of this agreement');
    setSession(res, user_id, true);
    return { ok: true };
  }));
  // V2: no test clock, and NO global reset (it would wipe other visitors). A fresh agreement is created instead.
  app.post('/api/agreements/:id/close', wrap(async (req) => closeAndCharge(db, stripe, need(req), param(req, 'id'))));
  app.post('/api/agreements/:id/days/:day/review-unknown', wrap(async (req) => { const b = z.object({ healthy: z.boolean(), note: z.string().max(500).optional() }).parse(req.body); return voteUnknownDay(db, need(req), param(req, 'id'), z.coerce.number().int().min(1).max(30).parse(param(req, 'day')), b.healthy, b.note); }));
  app.get('/api/agreements/:id/close-status', wrap(async (req) => closeStatus(db, stripe, need(req), param(req, 'id'))));

  app.use(express.static(path.resolve(process.cwd(), 'public'), { index: 'index.html', maxAge: 0 }));
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not found')));
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) return res.status(422).json({ error: 'validation failed', details: err.issues.slice(0, 8).map((i) => `${i.path.join('.')}: ${i.message}`) });
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code });
    if (err instanceof StripeApiError) return res.status(err.code === 'not_configured' ? 503 : 502).json({ error: err.code === 'not_configured' ? err.message : 'payment provider error: ' + err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    console.error('[error]', err?.message);
    res.status(500).json({ error: 'internal error' });
  });
  return app;
}
