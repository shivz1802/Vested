import type { Db, Queryable } from '../db/db.js';
import { config } from '../config.js';
import { newId } from '../services/common.js';
import type { EmailTransport } from './email.js';
import { SLACK_URL, type SlackTransport } from './slack.js';

/** The events Vested notifies about. External messages carry the label and a link only. */
export const EVENTS = {
  INCIDENT_OPENED: 'Incident opened', CHANGE_PAUSED: 'Change paused', FIX_DEPLOYED: 'Fix deployed', VOTE_NEEDED: 'Vote needed',
  DECISION_MADE: 'Decision made', REVIEWER_HANDOFF: 'Reviewer hand-off', INVOICE_PAID: 'Invoice paid', PAYMENT_FAILED: 'Payment failed',
} as const;
export type NotifyEvent = keyof typeof EVENTS;
export interface Transports { email?: EmailTransport | null; slack?: SlackTransport | null; slackDefaultUrl?: string }

const settingsFor = async (q: Queryable, orgId: string) =>
  (await q.query<any>('SELECT in_app, email, slack, slack_webhook_url FROM notification_settings WHERE org_id=$1', [orgId])).rows[0] ?? { in_app: true, email: false, slack: false, slack_webhook_url: null };

/**
 * Emit one event, inside the caller's transaction. `key` makes it idempotent: the same key never notifies twice.
 * In-app rows are written now; email/Slack rows go to notification_outbox and are delivered by the worker.
 * `message` is the in-app text (inside the authenticated app); email/Slack get only the label and a link.
 */
export async function emit(q: Queryable, event: NotifyEvent, args: { key: string; agreementId: string; incidentId?: string; message?: string }) {
  const first = await q.query('INSERT INTO notification_events(event_key,event,agreement_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING event_key', [args.key, event, args.agreementId]);
  if (!first.rows[0]) return false;
  const a = (await q.query<any>('SELECT agency_org_id, client_org_id FROM agreements WHERE id=$1', [args.agreementId])).rows[0];
  if (!a) return false;
  const path = args.incidentId ? `/#/incidents/${args.incidentId}` : `/#/agreements/${args.agreementId}`;
  const link = config.publicUrl + path;
  const subject = `Vested: ${EVENTS[event]}`;
  const body = `${EVENTS[event]}. Open in Vested: ${link}`;
  for (const org of [a.agency_org_id, a.client_org_id]) {
    const s = await settingsFor(q, org);
    if (s.in_app) await q.query('INSERT INTO notifications(id,org_id,agreement_id,kind,message) VALUES ($1,$2,$3,$4,$5)', [newId('ntf'), org, args.agreementId, event, args.message ?? `${EVENTS[event]}.`]);
    if (s.email) {
      const to = (await q.query<any>(`SELECT DISTINCT u.email FROM memberships m JOIN users u ON u.id=m.user_id WHERE m.org_id=$1 AND m.revoked_at IS NULL`, [org])).rows;
      for (const r of to) await q.query('INSERT INTO notification_outbox(id,event_key,org_id,channel,target,subject,body) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING', [newId('nob'), args.key, org, 'email', r.email, subject, body]);
    }
    if (s.slack) await q.query('INSERT INTO notification_outbox(id,event_key,org_id,channel,target,subject,body) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING', [newId('nob'), args.key, org, 'slack', 'org', subject, body]);
  }
  return true;
}

const MAX_ATTEMPTS = 6;
/** Deliver pending email/Slack rows. A transient failure retries with backoff; a channel switched off since is cancelled. */
export async function processNotifications(db: Db, t: Transports, limit = 50) {
  let sent = 0;
  for (let i = 0; i < limit; i++) {
    const row = await db.tx(async (q) => {
      const r = (await q.query<any>(`SELECT * FROM notification_outbox WHERE status='PENDING' AND next_attempt_at <= now() ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
      if (r) await q.query(`UPDATE notification_outbox SET attempts=attempts+1, next_attempt_at=now() + interval '10 minutes' WHERE id=$1`, [r.id]); // lease
      return r;
    });
    if (!row) break;
    const finish = (status: string, err: string | null) => db.query(`UPDATE notification_outbox SET status=$2, last_error=$3, sent_at=CASE WHEN $2='SENT' THEN now() ELSE sent_at END WHERE id=$1`, [row.id, status, err]);
    const s = await settingsFor(db, row.org_id);
    try {
      if (row.channel === 'email') {
        if (!s.email) { await finish('CANCELLED', 'email switched off by the organization'); continue; }
        if (!t.email) { await finish('CANCELLED', 'email is not configured on this deployment'); continue; }
        await t.email.send({ to: row.target, subject: row.subject, text: row.body });
      } else {
        const url = s.slack_webhook_url || t.slackDefaultUrl || '';
        if (!s.slack) { await finish('CANCELLED', 'Slack switched off by the organization'); continue; }
        if (!t.slack || !SLACK_URL.test(url)) { await finish('CANCELLED', 'no Slack webhook configured'); continue; }
        await t.slack.send(url, row.body);
      }
      await finish('SENT', null); sent++;
    } catch (e: any) {
      const final = row.attempts + 1 >= MAX_ATTEMPTS;
      await db.query(`UPDATE notification_outbox SET status=$2, last_error=$3, next_attempt_at=now() + make_interval(mins => $4) WHERE id=$1`, [row.id, final ? 'FAILED' : 'PENDING', String(e?.message).slice(0, 300), Math.min(60, 2 ** row.attempts)]);
    }
  }
  return sent;
}
