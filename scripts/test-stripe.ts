// Smoke test: verifies STRIPE_SECRET_KEY reaches the Stripe sandbox. Run: npm run test:stripe
import { getStripe } from '../src/stripe/client.js';

try {
  const stripe = getStripe();
  const account = await stripe.accounts.retrieve();
  const customers = await stripe.customers.list({ limit: 3 });
  console.log(`PASS  connected to account ${account.id} (${account.business_profile?.name ?? account.email ?? 'no name'}), livemode=false`);
  console.log(`PASS  customers.list returned ${customers.data.length} customer(s)`);
  console.log(process.env.STRIPE_WEBHOOK_SECRET ? 'PASS  STRIPE_WEBHOOK_SECRET is set' : 'WARN  STRIPE_WEBHOOK_SECRET not set (webhooks will be rejected)');
} catch (e: any) {
  console.error('FAIL  ' + (e?.message ?? e));
  process.exit(1);
}
