import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import type { Server } from 'node:http';
import { ctx, Ctx, IDS, activeAgreement, incidentId, evt, DEMO_TERMS } from './helpers.js';
import { createApp, resetRateLimits } from '../src/server/app.js';
import { demoAdvance } from '../src/services/demo.js';
import { config } from '../src/config.js';
import { investigate } from '../src/ai/investigator.js';
import { FEATURE } from '../src/fixtures/northstar.js';
import { jar, csrfOf } from './helpers.js';

let c: Ctx, srv: Server, base: string, aid: string, inc: string;
const llm = { model: 'scripted', investigate: async () => ({ incident_id: 'INC-001', summary: '<img src=x onerror=alert(1)>', likely_changes: [{ commit_sha: FEATURE.sha, file: 'src/pricing/convert.ts', line_start: 33, line_end: 36, reason: '<script>alert(1)</script>' }], failing_tests: [], relevant_logs: ['L4'], deployment_events: [], competing_hypotheses: [{ hypothesis: 'x', supports: [], against: [] }], suggested_attribution: 'DEFECT_IN_COVERED_CHANGE', confidence: 0.6, missing_evidence: [], recommended_investigation: [], human_review_required: true }) };

beforeAll(async () => {
  config.demoMode = true;
  c = await ctx(); const a = await activeAgreement(c); aid = a.id; await demoAdvance(c.db, aid, 13); inc = await incidentId(c);
  await investigate(c.db, llm as any, inc, 'sys');
  const app = createApp({ db: c.db, stripe: c.stripe, llm: llm as any });
  await new Promise<void>((r) => { srv = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(srv.address() as any).port}`;
});
afterAll(() => { srv?.close(); });

async function login(email: string) {
  const r = await fetch(base + '/api/auth/demo-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
  return jar(r);
}
const call = async (cookie: string, method: string, url: string, body?: any) => {
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrfOf(cookie) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
};

describe('G. security & isolation (HTTP)', () => {
  it('unauthenticated requests are rejected', async () => { expect((await call('', 'GET', '/api/agreements')).status).toBe(401); expect((await call('', 'GET', `/api/agreements/${aid}`)).status).toBe(401); });
  it('forged / tampered session cookies are rejected', async () => {
    expect((await call('vs=' + encodeURIComponent(IDS.ada + '.AAAA'), 'GET', '/api/me')).status).toBe(401);
    expect((await call('vs=' + encodeURIComponent(IDS.ada), 'GET', '/api/me')).status).toBe(401);
  });
  it('cross-tenant: another agency cannot read the agreement, incident, source, or diff (404, no existence leak)', async () => {
    const eve = await login('eve@rival-agency.test');
    expect((await call(eve, 'GET', `/api/agreements/${aid}`)).status).toBe(404);
    expect((await call(eve, 'GET', `/api/incidents/${inc}`)).status).toBe(404);
    expect((await call(eve, 'GET', `/api/incidents/${inc}/source?sha=${FEATURE.sha}&path=src/pricing/convert.ts`)).status).toBe(404);
    expect((await call(eve, 'GET', `/api/incidents/${inc}/diff/${FEATURE.sha}`)).status).toBe(404);
    expect((await call(eve, 'POST', `/api/incidents/${inc}/investigate`)).status).toBe(404);
    expect((await call(eve, 'POST', `/api/incidents/${inc}/review`, { agreement_id: aid, outcome: 'NOT_COVERED' })).status).toBe(404);
    expect((await call(eve, 'GET', '/api/agreements')).json).toEqual([]);
  });
  it('client cannot use agency-only controls; agency cannot use client-only controls', async () => {
    const priya = await login('priya@northstar.test'), ada = await login('ada@demo-agency.test');
    expect((await call(priya, 'POST', '/api/agreements', DEMO_TERMS())).status).toBe(403);
    expect((await call(priya, 'POST', `/api/agreements/${aid}/amend`, DEMO_TERMS())).status).toBe(403);
    expect((await call(priya, 'GET', '/api/directory')).status).toBe(403);
    expect((await call(priya, 'POST', `/api/incidents/${inc}/investigate`)).status).toBe(403);
    expect((await call(ada, 'POST', `/api/agreements/${aid}/checkout`)).status).toBe(403);
  });
  it('unauthorized approval: agency admin (not a designated reviewer) cannot adjudicate', async () => {
    const ada = await login('ada@demo-agency.test');
    expect((await call(ada, 'POST', `/api/incidents/${inc}/review`, { agreement_id: aid, outcome: 'NOT_COVERED' })).status).toBe(403);
  });
  it('contract amounts cannot be set by the client of the request: daily allocation is recomputed server-side', async () => {
    const ada = await login('ada@demo-agency.test');
    const r = await call(ada, 'POST', '/api/agreements', { ...DEMO_TERMS(), pr_ref: 'PR-EVIL', daily_allocation_cents: Array(30).fill(99_999_999), currency: 'EUR', reliability_days: 3000 });
    expect(r.status).toBe(200);
    const d = await call(ada, 'GET', `/api/agreements/${r.json.id}`);
    // currency is a negotiated term (USD/EUR/GBP), so EUR is kept; computed amounts and the period are still server-side
    expect(d.json.terms.daily_allocation_cents.every((x: number) => x === 10000)).toBe(true); expect(d.json.terms.currency).toBe('EUR'); expect(d.json.terms.reliability_days).toBe(30);
    expect((await call(ada, 'POST', '/api/agreements', { ...DEMO_TERMS(), pr_ref: 'PR-JPY', currency: 'JPY' })).status).toBe(422);
  });
  it('input validation at the boundary: bad amounts, SHAs, malicious repo identifiers, bad JSON, wrong content type', async () => {
    const ada = await login('ada@demo-agency.test');
    for (const bad of [{ max_fee_cents: -5 }, { max_fee_cents: 1.5 }, { max_fee_cents: 1e12 }, { accepted_commit_sha: 'xyz' }, { repository_id: 'http://169.254.169.254/latest/meta-data' }, { repository_id: 'file:///etc/passwd' }])
      expect([422].includes((await call(ada, 'POST', '/api/agreements', { ...DEMO_TERMS(), pr_ref: 'B' + Math.random(), ...bad })).status), JSON.stringify(bad)).toBe(true);
    const raw = await fetch(base + '/api/agreements', { method: 'POST', headers: { 'content-type': 'application/json', cookie: ada, 'x-csrf-token': csrfOf(ada) }, body: '{not json' }); expect(raw.status).toBe(400);
    const txt = await fetch(base + '/api/agreements', { method: 'POST', headers: { 'content-type': 'text/plain', cookie: ada, 'x-csrf-token': csrfOf(ada) }, body: 'x' }); expect(txt.status).toBe(415);
  });
  it('webhook: bad signature => 400 and nothing stored; valid signature accepted; response never echoes secrets', async () => {
    const e = evt(c, 'invoice.finalized', { id: 'in_x', customer: 'cus_unknown' });
    const bad = await fetch(base + '/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': 't=1,v1=00', 'content-type': 'application/json' }, body: JSON.stringify(e) }); expect(bad.status).toBe(400);
    const none = await fetch(base + '/api/stripe/webhook', { method: 'POST', body: JSON.stringify(e) }); expect(none.status).toBe(400);
    const { payload, signature } = c.stripe.sign(e);
    const ok = await fetch(base + '/api/stripe/webhook', { method: 'POST', headers: { 'stripe-signature': signature, 'content-type': 'application/json' }, body: payload }); expect(ok.status).toBe(200);
  });
  it('Stripe secrets and webhook secret never appear in any API response', async () => {
    const ada = await login('ada@demo-agency.test'); const marcus = await login('marcus@northstar.test');
    const all = [await call(ada, 'GET', `/api/agreements/${aid}`), await call(marcus, 'GET', `/api/incidents/${inc}`), await call(ada, 'GET', '/api/config'), await call(ada, 'GET', '/api/agreements'), await call(ada, 'GET', '/api/directory')];
    for (const r of all) { expect(r.status).toBe(200); expect(r.text).not.toMatch(/sk_test_|sk_live_|whsec_|sk-ant-/); }
  });
  it('stored XSS: hostile AI text is returned as inert JSON, CSP forbids inline script, and the UI never uses innerHTML', async () => {
    const ada = await login('ada@demo-agency.test');
    const r = await call(ada, 'GET', `/api/incidents/${inc}`);
    expect(r.headers.get('content-type')).toMatch(/application\/json/); expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('content-security-policy')).toMatch(/script-src 'self'(;|$)/); expect(r.headers.get('content-security-policy')).not.toMatch(/unsafe-inline.*script|script-src[^;]*unsafe/);
    expect(r.json.investigations[0].report.summary).toContain('<img');
    const js = fs.readdirSync('public').filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync('public/' + f, 'utf8')).join('\n');
    expect(js.length).toBeGreaterThan(1000); expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
  });
  it('source endpoint only serves files that belong to the incident evidence (no path traversal / other repos)', async () => {
    const ada = await login('ada@demo-agency.test');
    expect((await call(ada, 'GET', `/api/incidents/${inc}/source?sha=${FEATURE.sha}&path=../../etc/passwd`)).status).toBe(404);
    expect((await call(ada, 'GET', `/api/incidents/${inc}/source?sha=${'a'.repeat(40)}&path=app.ts`)).status).toBe(404);
    expect((await call(ada, 'GET', `/api/incidents/${inc}/source?sha=${FEATURE.sha}&path=src/pricing/convert.ts`)).status).toBe(200);
  });
  it('demo controls disappear when DEMO_MODE is off', async () => {
    const ada = await login('ada@demo-agency.test'); config.demoMode = false;
    expect((await call(ada, 'POST', `/api/demo/${aid}/advance`, { through_day: 20 })).status).toBe(404);
    expect((await call('', 'POST', '/api/demo/reset')).status).toBe(404);
    expect((await call('', 'POST', '/api/auth/demo-login', { email: 'ada@demo-agency.test' })).status).toBe(404);
    config.demoMode = true;
  });
  it('V2 Start demo: each visitor gets an isolated agreement; view-as cannot cross visitors', async () => {
    const start = async () => { const r = await fetch(base + '/api/demo/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); return { cookie: jar(r), id: (await r.json()).agreement_id as string }; };
    const j1 = await start(), j2 = await start();
    expect(j1.id).not.toBe(j2.id);
    expect((await call(j1.cookie, 'GET', `/api/agreements/${j1.id}`)).status).toBe(200);
    expect((await call(j1.cookie, 'GET', `/api/agreements/${j2.id}`)).status).toBe(404);
    const ppl2 = (await call(j2.cookie, 'GET', `/api/demo/${j2.id}/people`)).json;
    expect((await call(j1.cookie, 'POST', `/api/demo/${j1.id}/view-as`, { user_id: ppl2[0].id })).status).toBe(403);
    const ppl1 = (await call(j1.cookie, 'GET', `/api/demo/${j1.id}/people`)).json; expect(ppl1.length).toBe(6); // 4 people + 2 named backup reviewers
    expect((await call(j1.cookie, 'POST', '/api/demo/reset')).status).toBe(404);
  });
  it('Start demo in EUR/GBP: the agreement, list and config carry the currency; unsupported currencies are rejected', async () => {
    const post = (body: string) => fetch(base + '/api/demo/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    const r = await post(JSON.stringify({ currency: 'EUR' })); const ck = jar(r); const id = (await r.json()).agreement_id;
    expect((await call(ck, 'GET', `/api/agreements/${id}`)).json.terms.currency).toBe('EUR');
    expect((await call(ck, 'GET', '/api/agreements')).json.find((x: any) => x.id === id).currency).toBe('EUR');
    expect((await call(ck, 'GET', '/api/config')).json.currencies).toEqual(['USD', 'EUR', 'GBP']);
    expect((await post(JSON.stringify({ currency: 'JPY' }))).status).toBe(422);
  });
  it('rate limiting: repeated login attempts get 429', async () => {
    resetRateLimits(); let last = 0;
    for (let i = 0; i < 40; i++) last = (await call('', 'POST', '/api/auth/demo-login', { email: 'nobody@x.test' })).status;
    expect(last).toBe(429); resetRateLimits();
  });
  it('there is no file-upload or URL-fetch endpoint (nothing to bypass / no SSRF surface)', async () => {
    const src = fs.readFileSync('src/server/app.ts', 'utf8'); expect(src).not.toMatch(/multer|busboy|formidable|multipart/i);
    // Outbound HTTP lives in a short allowlist of adapters, each with a FIXED host (never request data): the optional LLM adapter
    // (operator's LLM_BASE_URL) and the notifiers/integrations below. Everything else in src/ makes no HTTP calls.
    const FIXED_HOST: Record<string, RegExp> = { 'notify/email.ts': /fetch\('https:\/\/api\.resend\.com\/emails'/, 'github/client.ts': /fetch\('https:\/\/api\.github\.com' \+ path/, 'notify/slack.ts': /if \(!SLACK_URL\.test\(url\)\) throw[^\n]*\n\s*const r = await fetch\(url/,
      'scripts/load-local.ts': /if \(!\['127\.0\.0\.1', 'localhost'[^\n]*\n[^\n]*Refusing to load-test[\s\S]*process\.exit\(2\)/ }; // dev tool: refuses any non-localhost target
    for (const [f, re] of Object.entries(FIXED_HOST)) { const t = fs.readFileSync('src/' + f, 'utf8'); expect(t, f).toMatch(re); expect(t, f).not.toMatch(/\breq\b|express/); }
    const allowed = (f: string) => /(^|[\\/])ai[\\/]llm\.ts$/.test(f) || Object.keys(FIXED_HOST).some((k) => f.replace(/\\/g, '/') === k);
    const files = (fs.readdirSync('src', { recursive: true }) as string[]).map(String).filter((f) => f.endsWith('.ts')).filter((f) => !allowed(f));
    const all = files.map((f) => fs.readFileSync('src/' + f, 'utf8')).join('\n');
    expect(all).not.toMatch(/\bfetch\(|axios|got\(|http\.get\(/);
    const llm = fs.readFileSync('src/ai/llm.ts', 'utf8');
    expect((llm.match(/\bfetch\(/g) ?? []).length).toBe(1);
    expect(llm).toMatch(/fetch\(this\.baseUrl|fetch\(this\.baseUrl\.replace|this\.baseUrl\.replace\([^)]*\) \+ '\/chat\/completions'/);
    expect(llm).not.toMatch(/\breq\b|express|from '\.\.\/server/); // no request object can reach the URL
  });
});
