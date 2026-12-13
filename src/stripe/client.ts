import Stripe from 'stripe';

/** Shared, lazily created Stripe client. Key comes from the environment only; sandbox (test-mode) keys only. */
let client: Stripe | null = null;
export function getStripe(): Stripe {
  if (client) return client;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  if (!/^(sk|rk)_test_/.test(key)) throw new Error('Refusing to use a non-test Stripe key');
  // No apiVersion override: the SDK pins the API version it was built against (stripe@23 => 2026-11-18.endive).
  client = new Stripe(key, { maxNetworkRetries: 2, timeout: 20_000, appInfo: { name: 'vested-mvp' } });
  return client;
}
export const stripePublishableKey = () => process.env.STRIPE_PUBLISHABLE_KEY ?? '';
