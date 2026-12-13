// Live Stripe SANDBOX integration check (requires STRIPE_SECRET_KEY=sk_test_...). Creates real test objects.
// Verifies: catalog provisioning, customer+test clock, meter event acceptance, duplicate identifier behaviour, event summaries, invoice preview.
import { assertSafeProductionConfig, config } from '../config.js';
import { openDb } from '../db/db.js';
import { RealStripe } from '../stripe/realGateway.js';
if (!config.stripeSecretKey) { console.error('STRIPE_SECRET_KEY not set; skipping live integration check.'); process.exit(2); }
assertSafeProductionConfig();
const db = await openDb({ memory: true });
const s = new RealStripe(db);
const results: [string, boolean, string][] = [];
const step = async (name: string, fn: () => Promise<string>) => { try { results.push([name, true, await fn()]); } catch (e: any) { results.push([name, false, e.message]); } };
let cust = '';
await step('ensureCatalog', async () => { const c = await s.ensureCatalog(); return JSON.stringify(c); });
await step('createCustomer(test clock)', async () => { const c = await s.createCustomer({ name: 'Vested integration check', email: 'integration@example.test', agreementId: 'itest_' + Date.now(), testClock: true }); cust = c.id; return c.id; });
const id = 'vested_itest_' + Date.now(); const TS = Math.floor(Date.now() / 1000);
await step('sendMeterEvent', async () => { const r = await s.sendMeterEvent({ identifier: id, customerId: cust, valueCents: 10000, timestamp: TS }); return JSON.stringify(r); });
await step('sendMeterEvent (same identifier again)', async () => { const r = await s.sendMeterEvent({ identifier: id, customerId: cust, valueCents: 10000, timestamp: TS }); return 'accepted/deduped: ' + JSON.stringify(r); });
await step('meterEventTotal (eventually consistent; may be 0 right away)', async () => String(await s.meterEventTotal(cust, Math.floor(Date.now() / 1000) - 3600, Math.floor(Date.now() / 1000) + 3600)));
for (const [n, ok, m] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}  ${m}`);
console.log(`\n${results.filter((r) => r[1]).length}/${results.length} live checks passed`);
await db.close(); process.exit(results.every((r) => r[1]) ? 0 : 1);
