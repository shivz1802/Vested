/**
 * XSS: every editable field, evidence and AI output is stored and served as inert JSON, never as HTML, and the UI
 * inserts every server string as a text node. Fields with a strict format reject markup outright.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import type { Server } from 'node:http';
import { ctx, Ctx, IDS, DEMO_TERMS, P, activeAgreement, incidentId, jar, csrfOf } from './helpers.js';
import { createApp } from '../src/server/app.js';
import { demoAdvance } from '../src/services/demo.js';
import { investigate } from '../src/ai/investigator.js';
import { submitReview } from '../src/services/reviews.js';
import { config } from '../src/config.js';
import { FEATURE } from '../src/fixtures/northstar.js';

const X = ['<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', "javascript:alert('x')", '</textarea><svg onload=alert(1)>', '{{constructor.constructor("alert(1)")()}}'];
const XS = X.join(' ');
let c: Ctx, srv: Server, base: string, aid: string, inc: string;

const llm = { model: 'scripted', investigate: async () => ({ incident_id: 'INC-001', summary: XS, likely_changes: [{ commit_sha: FEATURE.sha, file: 'src/pricing/convert.ts', line_start: 33, line_end: 36, reason: XS }], failing_tests: [], relevant_logs: ['L4'], deployment_events: [], competing_hypotheses: [{ hypothesis: XS, supports: [], against: [] }], suggested_attribution: 'DEFECT_IN_COVERED_CHANGE', confidence: 0.6, missing_evidence: [XS], recommended_investigation: [XS], human_review_required: true }) };

beforeAll(async () => {
  config.demoMode = true;
  c = await ctx(); aid = (await activeAgreement(c)).id; await demoAdvance(c.db, aid, 13); inc = await incidentId(c);
  await c.db.query(`INSERT INTO incident_evidence(id,incident_id,kind,ref_key,payload,content_hash) VALUES ('ev_xss',$1,'log','L-xss',$2,'x')`, [inc, JSON.stringify({ level: 'ERROR', message: XS })]);
  await investigate(c.db, llm as any, inc, 'sys');
  await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: aid, outcome: 'NOT_COVERED', note: XS });
  const app = createApp({ db: c.db, stripe: c.stripe, llm: llm as any });
  await new Promise<void>((r) => { srv = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(srv.address() as any).port}`;
});
afterAll(() => { srv?.close(); });

const login = async (email: string) => jar(await fetch(base + '/api/auth/demo-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) }));
const call = async (ck: string, method: string, url: string, body?: any) => {
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie: ck, 'x-csrf-token': csrfOf(ck) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
};
const inertJson = (r: { headers: Headers }) => {
  expect(r.headers.get('content-type')).toMatch(/^application\/json/);
  expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  expect(r.headers.get('content-security-policy')).toMatch(/script-src 'self'(;|$)/);
};

describe('XSS: editable fields', () => {
  it('every free-text agreement field round-trips verbatim as JSON and is never rendered as HTML by the server', async () => {
    const ada = await login('ada@demo-agency.test');
    const terms = { ...DEMO_TERMS(), pr_ref: 'PR-<b>x</b>', title: XS.slice(0, 190), target_branch: '<svg onload=alert(1)>', production_deployment_ref: '"><img src=x>',
      covered_defect_definition: XS, exclusions: X, health_criteria: { ...DEMO_TERMS().health_criteria, services: X } };
    const r = await call(ada, 'POST', '/api/agreements', terms); expect(r.status).toBe(200); inertJson(r);
    const d = await call(ada, 'GET', `/api/agreements/${r.json.id}`); inertJson(d);
    expect(d.json.terms.title).toBe(terms.title); expect(d.json.terms.pr_ref).toBe(terms.pr_ref); expect(d.json.terms.target_branch).toBe(terms.target_branch);
    expect(d.json.terms.covered_defect_definition).toBe(XS); expect(d.json.terms.exclusions).toEqual(X); expect(d.json.terms.health_criteria.services).toEqual(X);
    const list = await call(ada, 'GET', '/api/agreements'); inertJson(list);
    expect(list.json.find((a: any) => a.id === r.json.id).title).toBe(terms.title);
  });

  it('review notes come back verbatim as JSON', async () => {
    const grace = await login('grace@demo-agency.test');
    const r = await call(grace, 'GET', `/api/incidents/${inc}`); inertJson(r);
    expect(r.json.decisions.find((d: any) => d.note).note).toBe(XS);
  });

  it('strictly formatted fields reject markup (422), and validation errors do not echo the input', async () => {
    const ada = await login('ada@demo-agency.test'), priya = await login('priya@northstar.test');
    const cases: [string, string, string, any][] = [
      [ada, 'POST', '/api/repositories', { full_name: '<script>/x' }],
      [priya, 'PUT', `/api/orgs/${IDS.client}/notification-settings`, { slack: true, slack_webhook_url: 'javascript:alert(1)' }],
      [ada, 'POST', '/api/agreements', { ...DEMO_TERMS(), accepted_commit_sha: '<script>' }],
      [ada, 'POST', '/api/agreements', { ...DEMO_TERMS(), currency: '<img>' }],
      ['', 'POST', '/api/auth/magic-link', { email: '<script>@x' }],
      [ada, 'POST', `/api/incidents/${inc}/review`, { agreement_id: aid, outcome: '<script>' }],
    ];
    for (const [ck, m, u, b] of cases) {
      const r = await call(ck, m, u, b);
      expect(r.status, u).toBe(422); inertJson(r);
      expect(r.text, u).not.toMatch(/<script>|<img>|javascript:/);
    }
  });

  it('unknown API paths answer JSON, not a reflected HTML page', async () => {
    const r = await call('', 'GET', '/api/%3Cscript%3Ealert(1)%3C%2Fscript%3E'); expect(r.status).toBe(404); inertJson(r);
    expect(r.text).not.toContain('<script>');
  });
});

describe('XSS: evidence and AI output', () => {
  it('hostile evidence and AI text are served as inert JSON strings', async () => {
    const ada = await login('ada@demo-agency.test');
    const r = await call(ada, 'GET', `/api/incidents/${inc}`); inertJson(r);
    expect(r.json.evidence.find((e: any) => e.ref_key === 'L-xss').payload.message).toBe(XS);
    const rep = r.json.investigations.find((i: any) => i.report)?.report;
    expect(rep.summary).toBe(XS); expect(rep.likely_changes[0].reason).toBe(XS); expect(rep.competing_hypotheses[0].hypothesis).toBe(XS);
  });
});

describe('XSS: the UI inserts server strings as text only', () => {
  const js = fs.readFileSync('public/app.js', 'utf8');

  it('h() puts every child string into a text node and never parses HTML', () => {
    // Run the real h() against a recording DOM: markup in a string must become one text node, never an element.
    const src = /const h = \(tag, attrs, \.\.\.kids\) => \{[\s\S]*?\n\};/.exec(js)![0];
    const made: string[] = [];
    class Node {}
    class El extends Node { kids: any[] = []; attrs: Record<string, string> = {}; className = ''; value = ''; constructor(public tag: string) { super(); made.push(tag); } append(k: any) { this.kids.push(k); } setAttribute(k: string, v: string) { this.attrs[k] = v; } addEventListener() {} }
    class Text extends Node { constructor(public data: string) { super(); } }
    const document = { createElement: (t: string) => new El(t), createTextNode: (s: string) => new Text(s) };
    const h = new Function('document', 'Node', `${src}; return h;`)(document, Node);
    const el = h('p', { title: X[1] }, X[0], [X[3], 42]);
    expect(made).toEqual(['p']);
    expect(el.kids.map((k: any) => k.data)).toEqual([X[0], X[3], '42']);
    expect(el.kids.every((k: any) => k instanceof Text)).toBe(true);
    expect(el.attrs.title).toBe(X[1]); // an attribute value, not markup
  });

  it('no HTML sinks, no string-built handlers, and links never take a URL from server data', () => {
    for (const f of fs.readdirSync('public').filter((x) => x.endsWith('.js'))) {
      const t = fs.readFileSync('public/' + f, 'utf8');
      expect(t, f).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|setTimeout\(\s*['"`]|srcdoc/);
    }
    // Every href is a hash route or a fixed https://dashboard.stripe.com/test/ template with an id in the path.
    const hrefs = [...js.matchAll(/href: ([^,)}]+)/g)].map((m) => m[1].trim());
    for (const v of hrefs) expect(v, v).toMatch(/^('#|`#|`https:\/\/dashboard\.stripe\.com\/test\/|demoAg \? `#)/);
  });
});
