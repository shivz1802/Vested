/** One email provider behind an adapter. Messages carry links only, never code or evidence. */
export interface EmailMessage { to: string; subject: string; text: string }
export interface EmailTransport { readonly name: string; send(m: EmailMessage): Promise<void> }

/** Resend (https://resend.com) over plain HTTPS: no SDK dependency. */
export class ResendEmail implements EmailTransport {
  readonly name = 'resend';
  constructor(private apiKey: string, private from: string) {}
  async send(m: EmailMessage) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [m.to], subject: m.subject, text: m.text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`email provider returned ${r.status}`); // never echo the body: it may contain the key context
  }
}

/** Returns null (feature off) when the key or sender is missing; the caller logs one clear line. */
export function emailFromEnv(env = process.env): EmailTransport | null {
  return env.RESEND_API_KEY && env.EMAIL_FROM ? new ResendEmail(env.RESEND_API_KEY, env.EMAIL_FROM) : null;
}
