import { describe, it, expect, beforeEach } from 'vitest';
import type { Server } from 'node:http';
import { ctx, Ctx, IDS, P, activeAgreement, incidentId, deliver, evt, jar, csrfOf } from './helpers.js';
import { demoAdvance, demoFixDeployed } from '../src/services/demo.js';
import { submitReview } from '../src/services/reviews.js';
import { processNotifications, EVENTS } from '../src/notify/notifier.js';
import type { EmailMessage, EmailTransport } from '../src/notify/email.js';
import type { SlackTransport } from '../src/notify/slack.js';
import { FEATURE } from '../src/fixtures/northstar.js';
import { createApp } from '../src/server/app.js';
import { config } from '../src/config.js';

const HOOK = 'https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXX';
class FakeEmail implements EmailTransport { readonly name = 'fake'; sent: EmailMessage[] = []; failNext = 0; async send(m: EmailMessage) { if (this.failNext-- > 0) throw new Error('503 from provider'); this.sent.push(m); } }
class FakeSlack implements SlackTransport { sent: { url: string; text: string }[] = []; failNext = 0; async send(url: string, text: string) { if (this.failNext-- > 0) throw new Error('Slack returned 500'); this.sent.push({ url, text }); } }

let c: Ctx, email: FakeEmail, slack: FakeSlack;
const setChannels = (org: string, s: { in_app?: boolean; email?: boolean; slack?: boolean; url?: string | null }) =>
  c.db.query('INSERT INTO notification_settings(org_id,in_app,email,slack,slack_webhook_url) VALUES ($1,$2,$3,$4,$5)', [org, s.in_app ?? true, s.email ?? false, s.slack ?? false, s.url ?? null]);
const run = () => processNotifications(c.db, { email, slack });
const n = async (sql: string, args: any[] = []) => (await c.db.query<any>(sql, args)).rows[0].n as number;
const invoice = (a: any, over: any = {}) => ({ id: 'in_1', customer: a.cust, subscription: a.subId, status: 'paid', amount_due: 0, amount_paid: 0, period_start: Math.floor(Date.now() / 1000) - 3600, period_end: Math.floor(Date.now() / 1000) + 3600, lines: { data: [] }, ...over });

beforeEach(async () => { c = await ctx(); email = new FakeEmail(); slack = new FakeSlack(); });

describe('notifier: one send per event, via the outbox', () => {
  it('a full incident lifecycle sends each event exactly once per enabled channel, with a link only', async () => {
    await setChannels(IDS.client, { email: true, slack: true, url: HOOK });
    const a = await activeAgreement(c);
    await demoAdvance(c.db, a.id, 11); const inc = await incidentId(c);
    await demoFixDeployed(c.db, a.id);
    await submitReview(c.db, await P(c, IDS.grace), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await submitReview(c.db, await P(c, IDS.marcus), { incidentId: inc, agreementId: a.id, outcome: 'CONFIRMED_COVERED_DEFECT' });
    await run(); await run(); // a second pass must send nothing new

    const events = ['INCIDENT_OPENED', 'CHANGE_PAUSED', 'FIX_DEPLOYED', 'VOTE_NEEDED', 'DECISION_MADE'] as const;
    const members = await n(`SELECT count(DISTINCT u.email)::int n FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.revoked_at IS NULL`, [IDS.client]);
    for (const e of events) {
      expect(slack.sent.filter((s) => s.text.startsWith(EVENTS[e])).length, e).toBe(1);
      expect(email.sent.filter((m) => m.subject === `Vested: ${EVENTS[e]}`).length, e).toBe(members);
    }
    // Only a label and a link: no commit SHAs, file names, amounts or evidence.
    for (const t of [...slack.sent.map((s) => s.text), ...email.sent.map((m) => m.text)]) {
      expect(t).toMatch(new RegExp(`^[A-Za-z -]+\\. Open in Vested: ${config.publicUrl.replace(/[.:/]/g, '\\$&')}/#/(incidents|agreements)/[a-z0-9_]+$`));
      expect(t).not.toContain(FEATURE.sha.slice(0, 7)); expect(t).not.toMatch(/convert\.ts|\$|€|£/);
    }
    expect(slack.sent.every((s) => s.url === HOOK)).toBe(true);
    expect(await n(`SELECT count(*)::int n FROM notification_outbox WHERE status<>'SENT'`)).toBe(0);
  });

  it('a duplicate Stripe webhook does not notify twice (invoice paid, payment failed)', async () => {
    await setChannels(IDS.client, { slack: true, url: HOOK });
    const a = await activeAgreement(c);
    const failed = evt(c, 'invoice.payment_failed', invoice(a, { id: 'in_f', status: 'open', amount_due: 30000 }));
    await deliver(c, failed); await deliver(c, failed);
    await deliver(c, evt(c, 'invoice.payment_failed', invoice(a, { id: 'in_f', status: 'open', amount_due: 30000 }))); // new event id, same invoice
    const paid = evt(c, 'invoice.paid', invoice(a, { id: 'in_p', status: 'paid', amount_paid: 30000 }));
    await deliver(c, paid); await deliver(c, paid);
    await run();
    expect(slack.sent.filter((s) => s.text.startsWith('Payment failed')).length).toBe(1);
    expect(slack.sent.filter((s) => s.text.startsWith('Invoice paid')).length).toBe(1);
    expect(await n(`SELECT count(*)::int n FROM notifications WHERE kind='PAYMENT_FAILED' AND org_id=$1`, [IDS.client])).toBe(1);
  });

  it('retries after a transient failure and then sends once', async () => {
    await setChannels(IDS.client, { email: false, slack: true, url: HOOK });
    const a = await activeAgreement(c);
    slack.failNext = 1;
    await demoAdvance(c.db, a.id, 11);
    await run();
    const failedRow = (await c.db.query<any>(`SELECT status, attempts, last_error FROM notification_outbox WHERE last_error IS NOT NULL`)).rows;
    expect(failedRow).toEqual([{ status: 'PENDING', attempts: 1, last_error: 'Slack returned 500' }]);
    expect(slack.sent.length).toBe(1); // the other event went through
    await c.db.query(`UPDATE notification_outbox SET next_attempt_at=now() WHERE status='PENDING'`); // backoff elapsed
    await run(); await run();
    expect(slack.sent.length).toBe(2);
    expect(await n(`SELECT count(*)::int n FROM notification_outbox WHERE status='SENT'`)).toBe(2);
  });

  it('an email provider outage retries up to the limit, then marks the row FAILED (never an endless loop)', async () => {
    await setChannels(IDS.agency, { email: true });
    const a = await activeAgreement(c);
    email.failNext = 100;
    await demoAdvance(c.db, a.id, 11);
    for (let i = 0; i < 8; i++) { await c.db.query(`UPDATE notification_outbox SET next_attempt_at=now() WHERE status='PENDING'`); await run(); }
    expect(await n(`SELECT count(*)::int n FROM notification_outbox WHERE status='FAILED' AND attempts=6`)).toBe(await n('SELECT count(*)::int n FROM notification_outbox'));
  });

  it('an opted-out org gets nothing; the default is in-app only', async () => {
    await setChannels(IDS.agency, { in_app: false, email: false, slack: false });
    const a = await activeAgreement(c);
    await demoAdvance(c.db, a.id, 11);
    await run();
    expect(await n('SELECT count(*)::int n FROM notifications WHERE org_id=$1', [IDS.agency])).toBe(0);
    expect(await n('SELECT count(*)::int n FROM notification_outbox WHERE org_id=$1', [IDS.agency])).toBe(0);
    expect(await n(`SELECT count(*)::int n FROM notifications WHERE org_id=$1 AND kind IN ('INCIDENT_OPENED','CHANGE_PAUSED')`, [IDS.client])).toBe(2);
    expect(await n('SELECT count(*)::int n FROM notification_outbox')).toBe(0);
    expect(slack.sent.length + email.sent.length).toBe(0);
  });

  it('a channel switched off after queuing is cancelled, not sent', async () => {
    await setChannels(IDS.client, { slack: true, url: HOOK });
    const a = await activeAgreement(c);
    await demoAdvance(c.db, a.id, 11);
    await c.db.query('UPDATE notification_settings SET slack=false WHERE org_id=$1', [IDS.client]);
    await run();
    expect(slack.sent.length).toBe(0);
    expect(await n(`SELECT count(*)::int n FROM notification_outbox WHERE status='CANCELLED'`)).toBe(2);
  });
});

describe('notification settings API', () => {
  it('admins of the org only; Slack URL validated and never returned', async () => {
    config.demoMode = true;
    const app = createApp({ db: c.db, stripe: c.stripe, llm: null, email });
    const srv: Server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const base = `http://127.0.0.1:${(srv.address() as any).port}`;
    const login = async (e: string) => jar(await fetch(base + '/api/auth/demo-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: e }) }));
    const call = async (ck: string, method: string, url: string, body?: any) => { const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json', cookie: ck, 'x-csrf-token': csrfOf(ck) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, json: await r.json().catch(() => null), text: '' }; };
    try {
      const priya = await login('priya@northstar.test'), marcus = await login('marcus@northstar.test'), eve = await login('eve@rival-agency.test');
      const url = `/api/orgs/${IDS.client}/notification-settings`;
      expect((await call(priya, 'GET', url)).json).toMatchObject({ in_app: true, email: false, slack: false, slack_webhook_configured: false });
      expect((await call(marcus, 'PUT', url, { slack: true })).status).toBe(403);
      expect((await call(eve, 'GET', url)).status).toBe(404);
      expect((await call(priya, 'PUT', url, { slack: true, slack_webhook_url: 'http://169.254.169.254/latest' })).status).toBe(422);
      const ok = await call(priya, 'PUT', url, { slack: true, slack_webhook_url: HOOK });
      expect(ok.status).toBe(200); expect(ok.json).toMatchObject({ slack: true, slack_webhook_configured: true });
      expect(JSON.stringify(ok.json)).not.toContain('hooks.slack.com');
    } finally { srv.close(); }
  });
});
