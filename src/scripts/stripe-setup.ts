// Provisions (idempotently) the Billing Meter, product and one metered price per supported currency
// (USD/EUR/GBP, 1 minor unit per meter unit, lookup_key vested_earned_<cur>) in the assigned Stripe SANDBOX.
import { assertSafeProductionConfig, config } from '../config.js';
import { openDb } from '../db/db.js';
import { RealStripe } from '../stripe/realGateway.js';
if (!config.stripeSecretKey) { console.error('Set STRIPE_SECRET_KEY (sandbox sk_test_...) first.'); process.exit(1); }
assertSafeProductionConfig();
const db = await openDb();
const cat = await new RealStripe(db).ensureCatalog();
console.log('Meter:', cat.meterId);
for (const [cur, id] of Object.entries(cat.prices)) console.log(`Price ${cur}:`, id);
console.log('Optional pins for .env: STRIPE_METER_ID, STRIPE_PRICE_ID (USD), STRIPE_PRICE_ID_EUR, STRIPE_PRICE_ID_GBP. They are also stored in app_settings and found by lookup_key.');
await db.close();
