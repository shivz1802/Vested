export const config = {
  port: Number(process.env.PORT ?? 3000),
  publicUrl: process.env.PUBLIC_URL ?? 'http://localhost:3000',
  sessionSecret: process.env.SESSION_SECRET ?? 'dev-only-insecure-secret-change-me-please-0000',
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
  meterEventName: 'vested_earned_cents',
};
export function assertSafeProductionConfig() {
  if (process.env.NODE_ENV === 'production' && config.sessionSecret.startsWith('dev-only')) throw new Error('SESSION_SECRET must be set in production');
  if (config.stripeSecretKey && !config.stripeSecretKey.startsWith('sk_test_') && !config.stripeSecretKey.startsWith('rk_test_'))
    throw new Error('Refusing to start: STRIPE_SECRET_KEY is not a test-mode key. Vested MVP is sandbox-only.');
}
