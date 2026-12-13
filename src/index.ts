import { config, assertSafeProductionConfig } from './config.js';
import { openDb } from './db/db.js';
import { seedBase } from './seed.js';
import { createApp } from './server/app.js';
import { RealStripe } from './stripe/realGateway.js';
import { StripeApiError, type StripeGateway } from './stripe/gateway.js';
import { AnthropicLlm, OpenAiCompatLlm } from './ai/llm.js';
import { processOutbox } from './services/billing.js';
import { runAccrual } from './services/accrual.js';
import { emailFromEnv } from './notify/email.js';
import { githubFromEnv } from './github/client.js';
import { processNotifications } from './notify/notifier.js';
import { RealSlack } from './notify/slack.js';
import { processIntegrationOutbox, reconcileGithubDeployments } from './github/deploys.js';

assertSafeProductionConfig();
const db = await openDb();
await seedBase(db);

const unconfigured = new Proxy({}, { get: (_t, p) => () => { throw new StripeApiError(`Stripe is not configured (${String(p)}): set STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET`, 'not_configured'); } }) as StripeGateway;
const stripe: StripeGateway = config.stripeSecretKey ? new RealStripe(db) : unconfigured;
const llm = config.anthropicKey ? new AnthropicLlm() : config.llmApiKey ? new OpenAiCompatLlm() : null;
const email = emailFromEnv();
if (!email) console.log(process.env.NODE_ENV === 'production'
  ? '[email] RESEND_API_KEY / EMAIL_FROM not set: email is off, so magic-link sign-in is DISABLED (only the demo works).'
  : '[email] RESEND_API_KEY / EMAIL_FROM not set: magic links are printed to this console (dev).');
const github = githubFromEnv();
if (!config.githubWebhookSecret) console.log('[github] GITHUB_WEBHOOK_SECRET not set: the GitHub deploy webhook is off (503).');
if (!github) console.log('[github] GITHUB_TOKEN not set: daily deployment reconciliation and GitHub evidence fetch are off.');
const app = createApp({ db, stripe, llm, email, github });

// Background workers: transactional-outbox delivery and real-time accrual for non-simulated agreements.
setInterval(() => { if (config.stripeSecretKey) processOutbox(db, stripe).catch((e) => console.error('[outbox]', e.message)); }, 5000).unref();
setInterval(async () => {
  try { for (const a of (await db.query<any>(`SELECT id FROM agreements WHERE status='ACTIVE' AND sim_now IS NULL`)).rows) await runAccrual(db, a.id, new Date()); } catch (e: any) { console.error('[accrual]', e.message); }
}, 60_000).unref();

// GitHub: retry queued deployments, and reconcile against the deployments API once a day (first pass 2 minutes after boot).
setInterval(() => { processIntegrationOutbox(db, github).catch((e) => console.error('[github] outbox', e.message)); }, 30_000).unref();
const reconcile = () => reconcileGithubDeployments(db, github).catch((e) => console.error('[github] reconcile', e.message));
setTimeout(reconcile, 120_000).unref(); setInterval(reconcile, 24 * 3600_000).unref();

// Notifications: deliver queued email/Slack messages (each org opts in per channel; messages carry a link only).
const slack = new RealSlack();
if (!process.env.SLACK_WEBHOOK_URL) console.log('[notify] SLACK_WEBHOOK_URL not set: Slack goes only to organizations that saved their own webhook.');
setInterval(() => { processNotifications(db, { email, slack, slackDefaultUrl: process.env.SLACK_WEBHOOK_URL }).catch((e) => console.error('[notify]', e.message)); }, 15_000).unref();

app.listen(config.port, () => console.log(`Vested listening on :${config.port}  demo=${config.demoMode} stripe=${!!config.stripeSecretKey} ai=${!!llm}`));
