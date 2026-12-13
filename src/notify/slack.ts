/** Slack incoming webhook. Only https://hooks.slack.com/services/... URLs are accepted (no other outbound target). */
export const SLACK_URL = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,200}$/;
export interface SlackTransport { send(url: string, text: string): Promise<void> }

export class RealSlack implements SlackTransport {
  async send(url: string, text: string) {
    if (!SLACK_URL.test(url)) throw new Error('not a Slack incoming-webhook URL');
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`Slack returned ${r.status}`);
  }
}
