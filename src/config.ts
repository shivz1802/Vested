import crypto from 'node:crypto';

export const config = {
  port: Number(process.env.PORT ?? 3000),
  publicUrl: process.env.PUBLIC_URL ?? 'http://localhost:3000',
  // Required in production (the app refuses to boot without it). In dev a random per-process secret is used: sessions reset on restart.
  sessionSecret: process.env.SESSION_SECRET || (process.env.NODE_ENV === 'production' ? '' : 'dev-' + crypto.randomBytes(32).toString('hex')),
  demoMode: process.env.DEMO_MODE === 'true',
  databaseUrl: process.env.DATABASE_URL || '',
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  aiModel: process.env.AI_MODEL || 'claude-sonnet-5-5',
  // Optional free/alternative provider (any OpenAI-compatible endpoint). Used only when ANTHROPIC_API_KEY is empty.
  llmApiKey: process.env.LLM_API_KEY || '',
  llmBaseUrl: process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai',
  llmModel: process.env.LLM_MODEL || 'gemini-2.5-flash',
  // Optional GitHub deploy signal. Missing secret => /api/github/webhook answers 503; missing token => no reconciliation / evidence fetch.
  githubWebhookSecret: process.env.GITHUB_WEBHOOK_SECRET || '',
  meterEventName: 'vested_earned_cents',
};
export function assertSafeProductionConfig() {
  if (process.env.NODE_ENV === 'production' && !config.sessionSecret) throw new Error('SESSION_SECRET must be set in production');
  if (process.env.NODE_ENV === 'production' && config.sessionSecret.length < 32) console.warn('[config] SESSION_SECRET is shorter than 32 characters; use a long random value');
  if (config.stripeSecretKey && !config.stripeSecretKey.startsWith('sk_test_') && !config.stripeSecretKey.startsWith('rk_test_'))
    throw new Error('Refusing to start: STRIPE_SECRET_KEY is not a test-mode key. Vested MVP is sandbox-only.');
}
