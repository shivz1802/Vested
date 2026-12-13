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
const app = createApp({ db, stripe, llm, email });

// Background workers: transactional-outbox delivery and real-time accrual for non-simulated agreements.
setInterval(() => { if (config.stripeSecretKey) processOutbox(db, stripe).catch((e) => console.error('[outbox]', e.message)); }, 5000).unref();
setInterval(async () => {
  try { for (const a of (await db.query<any>(`SELECT id FROM agreements WHERE status='ACTIVE' AND sim_now IS NULL`)).rows) await runAccrual(db, a.id, new Date()); } catch (e: any) { console.error('[accrual]', e.message); }
}, 60_000).unref();

app.listen(config.port, () => console.log(`Vested listening on :${config.port}  demo=${config.demoMode} stripe=${!!config.stripeSecretKey} ai=${!!llm}`));
