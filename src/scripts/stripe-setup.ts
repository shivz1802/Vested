// Provisions (idempotently) the Billing Meter, product and $0.01/unit metered price in the assigned Stripe SANDBOX.
import { assertSafeProductionConfig, config } from '../config.js';
import { openDb } from '../db/db.js';
import { RealStripe } from '../stripe/realGateway.js';
if (!config.stripeSecretKey) { console.error('Set STRIPE_SECRET_KEY (sandbox sk_test_...) first.'); process.exit(1); }
assertSafeProductionConfig();
const db = await openDb();
const cat = await new RealStripe(db).ensureCatalog();
console.log('Meter:', cat.meterId, '\nPrice:', cat.priceId, '\nSet STRIPE_METER_ID / STRIPE_PRICE_ID in .env to pin them (optional; they are also stored in app_settings).');
await db.close();
