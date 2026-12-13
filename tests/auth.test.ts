import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Server } from 'node:http';
import { ctx, Ctx, IDS, activeAgreement, incidentId, jar, csrfOf } from './helpers.js';
import { createApp, resetRateLimits } from '../src/server/app.js';
import { demoAdvance } from '../src/services/demo.js';
import { config } from '../src/config.js';
import { sessionCookies, LOGIN_TTL_MS } from '../src/server/session.js';
import type { EmailMessage, EmailTransport } from '../src/notify/email.js';

class FakeEmail implements EmailTransport { readonly name = 'fake'; sent: EmailMessage[] = []; async send(m: EmailMessage) { this.sent.push(m); } }
let c: Ctx, srv: Server, base: string, aid: string, inc: string; const mail = new FakeEmail();

beforeAll(async () => {
  config.demoMode = true;
  c = await ctx(); aid = (await activeAgreement(c)).id; await demoAdvance(c.db, aid, 13); inc = await incidentId(c);
  const app = createApp({ db: c.db, stripe: c.stripe, llm: null, email: mail });
  await new Promise<void>((r) => { srv = app.listen(0, () => r()); });
  base = `http://127.0.0.1:${(srv.address() as any).port}`;
});
afterAll(() => { srv?.close(); });
beforeEach(() => { resetRateLimits(); mail.sent = []; });

const call = async (cookie: string, method: string, url: string, body?: any, csrf = csrfOf(cookie)) => {
  const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, cookie: jar(r), setCookie: r.headers.getSetCookie() };
};
const tokenFrom = (m: EmailMessage) => /token=([A-Za-z0-9_-]+)/.exec(m.text)![1];
async function magicLogin(email: string) {
  await call('', 'POST', '/api/auth/magic-link', { email });
  const r = await call('', 'POST', '/api/auth/verify', { token: tokenFrom(mail.sent.at(-1)!) });
  expect(r.status).toBe(200); return r.cookie;
}
const demoLogin = async (email: string) => (await call('', 'POST', '/api/auth/demo-login', { email })).cookie;

describe('magic-link sign-in', () => {
  it('emails a one-time link and exchanges it for an httpOnly, SameSite=Lax session (not a demo session)', async () => {
    expect((await call('', 'POST', '/api/auth/magic-link', { email: 'MARCUS@northstar.test' })).json).toEqual({ ok: true });
    expect(mail.sent.length).toBe(1); expect(mail.sent[0].to).toBe('marcus@northstar.test');
    expect(mail.sent[0].text).toMatch(/#\/login\?token=/);
    const token = tokenFrom(mail.sent[0]);
    // Only a hash is stored.
    expect((await c.db.query<any>('SELECT count(*)::int n FROM auth_tokens WHERE token_hash=$1', [token])).rows[0].n).toBe(0);
    const r = await call('', 'POST', '/api/auth/verify', { token });
    expect(r.status).toBe(200);
    const vs = r.setCookie.find((x) => x.startsWith('vs='))!;
    expect(vs).toMatch(/HttpOnly/); expect(vs).toMatch(/SameSite=Lax/); expect(vs).toMatch(/Max-Age=43200/);
    const me = await call(r.cookie, 'GET', '/api/me');
    expect(me.json.user.id).toBe(IDS.marcus); expect(me.json.demo_session).toBe(false);
  });

  it('unknown address: same answer, no email (no account enumeration)', async () => {
    expect((await call('', 'POST', '/api/auth/magic-link', { email: 'nobody@nowhere.test' })).json).toEqual({ ok: true });
    expect(mail.sent.length).toBe(0);
  });

  it('a reused token is rejected', async () => {
    await call('', 'POST', '/api/auth/magic-link', { email: 'grace@demo-agency.test' });
    const token = tokenFrom(mail.sent[0]);
    expect((await call('', 'POST', '/api/auth/verify', { token })).status).toBe(200);
    expect((await call('', 'POST', '/api/auth/verify', { token })).status).toBe(401);
  });

  it('an expired token is rejected', async () => {
    await call('', 'POST', '/api/auth/magic-link', { email: 'grace@demo-agency.test' });
    const token = tokenFrom(mail.sent[0]);
    await c.db.query(`UPDATE auth_tokens SET expires_at = now() - interval '1 second' WHERE used_at IS NULL`);
    expect((await call('', 'POST', '/api/auth/verify', { token })).status).toBe(401);
    expect((await call('', 'POST', '/api/auth/verify', { token: 'x'.repeat(43) })).status).toBe(401);
  });

  it('an expired session cookie is rejected', async () => {
    const old = sessionCookies(IDS.priya, false, Date.now() - LOGIN_TTL_MS - 1000).map((x) => x.split(';')[0]).join('; ');
    expect((await call(old, 'GET', '/api/me')).status).toBe(401);
  });

  it('legacy unsigned / old-format cookies are rejected', async () => {
    expect((await call('vs=' + encodeURIComponent(IDS.ada + '.AAAA'), 'GET', '/api/me')).status).toBe(401);
  });

  it('in production without an email provider, real sign-in is off and only the demo works', async () => {
    const prev = process.env.NODE_ENV; process.env.NODE_ENV = 'production';
    const app = createApp({ db: c.db, stripe: c.stripe, llm: null, email: null });
    process.env.NODE_ENV = prev;
    const s2: Server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const b2 = `http://127.0.0.1:${(s2.address() as any).port}`;
    try {
      expect((await (await fetch(b2 + '/api/config')).json()).email_login).toBe(false);
      const r = await fetch(b2 + '/api/auth/magic-link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'marcus@northstar.test' }) });
      expect(r.status).toBe(503);
      expect((await fetch(b2 + '/api/demo/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);
    } finally { s2.close(); }
  });
});

describe('CSRF', () => {
  it('a state-changing request with a session but without the token is refused', async () => {
    const ada = await demoLogin('ada@demo-agency.test');
    expect((await call(ada, 'POST', `/api/agreements/${aid}/accept`, { version: 1 }, '')).status).toBe(403);
    expect((await call(ada, 'POST', `/api/agreements/${aid}/accept`, { version: 1 }, 'forged')).status).toBe(403);
    // With the token the request reaches the business rule (already accepted -> 409).
    expect((await call(ada, 'POST', `/api/agreements/${aid}/accept`, { version: 1 })).status).toBe(409);
  });
  it("one session's token does not work for another session", async () => {
    const a = await demoLogin('ada@demo-agency.test'), b = await demoLogin('ada@demo-agency.test');
    expect((await call(a, 'POST', `/api/agreements/${aid}/accept`, { version: 1 }, csrfOf(b))).status).toBe(403);
  });
});

describe('persona switching and demo powers only inside demo sessions', () => {
  it('a real (magic-link) session cannot use "Viewing as" or the demo controls, and sees no demo controls', async () => {
    const priya = await magicLogin('priya@northstar.test');
    expect((await call(priya, 'POST', `/api/demo/${aid}/view-as`, { user_id: IDS.grace })).status).toBe(403);
    expect((await call(priya, 'GET', `/api/demo/${aid}/people`)).status).toBe(403);
    expect((await call(priya, 'POST', `/api/demo/${aid}/advance`, { by: 1 })).status).toBe(403);
    expect((await call(priya, 'GET', `/api/agreements/${aid}`)).json.agreement.demo_mode).toBe(false);
  });
  it('a demo session can switch persona inside its agreement', async () => {
    const priya = await demoLogin('priya@northstar.test');
    expect((await call(priya, 'POST', `/api/demo/${aid}/view-as`, { user_id: IDS.grace })).status).toBe(200);
  });
  it('demo login only works for seeded demo personas, never for a real account', async () => {
    await c.db.query(`INSERT INTO users(id,email,name) VALUES ('u_real','real@northstar.test','Real Person')`);
    await c.db.query(`INSERT INTO memberships(id,user_id,org_id,role) VALUES ('m_real','u_real',$1,'admin')`, [IDS.client]);
    expect((await call('', 'POST', '/api/auth/demo-login', { email: 'real@northstar.test' })).status).toBe(401);
    // ...and "Viewing as" cannot jump into a real account either.
    const priya = await demoLogin('priya@northstar.test');
    expect((await call(priya, 'POST', `/api/demo/${aid}/view-as`, { user_id: 'u_real' })).status).toBe(403);
  });
});

describe('roles', () => {
  it('votes: only the seated reviewer may decide (admin, backup before hand-off and other tenants are refused)', async () => {
    const ada = await demoLogin('ada@demo-agency.test'), kofi = await demoLogin('kofi@demo-agency.test'), eve = await demoLogin('eve@rival-agency.test'), grace = await demoLogin('grace@demo-agency.test');
    const vote = (ck: string) => call(ck, 'POST', `/api/incidents/${inc}/review`, { agreement_id: aid, outcome: 'NOT_COVERED' });
    expect((await vote(ada)).status).toBe(403);
    expect((await vote(kofi)).status).toBe(403);
    expect((await vote(eve)).status).toBe(404);
    expect((await vote(grace)).status).toBe(200);
  });
  it('Close and charge: only a party admin; tech leads and the independent reviewer are refused; other tenants get 404', async () => {
    const grace = await demoLogin('grace@demo-agency.test'), marcus = await demoLogin('marcus@northstar.test'), ines = await demoLogin('ines@independent.test'), eve = await demoLogin('eve@rival-agency.test');
    for (const ck of [grace, marcus]) expect((await call(ck, 'POST', `/api/agreements/${aid}/close`)).status).toBe(403);
    expect([403, 404]).toContain((await call(ines, 'POST', `/api/agreements/${aid}/close`)).status);
    expect((await call(eve, 'POST', `/api/agreements/${aid}/close`)).status).toBe(404);
  });
  it('cross-tenant: another tenant gets 404 on every agreement route', async () => {
    const eve = await demoLogin('eve@rival-agency.test');
    for (const [m, u, b] of [
      ['GET', `/api/agreements/${aid}`], ['GET', `/api/agreements/${aid}/close-status`], ['GET', `/api/agreements/${aid}/invoice-preview`],
      ['POST', `/api/agreements/${aid}/accept`, { version: 1 }], ['POST', `/api/agreements/${aid}/checkout`], ['POST', `/api/agreements/${aid}/payment-recovery`],
      ['POST', `/api/agreements/${aid}/days/1/review-unknown`, { healthy: true }], ['POST', `/api/demo/${aid}/advance`, { by: 1 }], ['POST', `/api/demo/${aid}/view-as`, { user_id: IDS.ada }],
    ] as [string, string, any?][]) expect((await call(eve, m, u, b)).status, `${m} ${u}`).toBe(404);
  });
  it('a reviewer who is not named on the agreement cannot drive its demo clock', async () => {
    const ines = await demoLogin('ines@independent.test');
    expect((await call(ines, 'POST', `/api/demo/${aid}/advance`, { by: 1 })).status).toBe(404); // not named on this agreement
  });
});
