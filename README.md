# Vested — Code earns its fee.

Reliability-earned billing for AI-first software agencies. Each production change gets a 30-day reliability agreement; a healthy UTC day earns 1/30 of the agreed maximum, a confirmed covered-defect day is never billed, and earned usage is metered to Stripe and invoiced monthly.

> **Honest status (read this first).** Built and tested in an environment with **no Stripe sandbox key, no Anthropic key and no hosting account**. So: the deterministic engine, database, tenant isolation, webhook handling, outbox, evidence validator and UI are implemented and covered by automated tests; **the live Stripe flow, the real-model AI run and the public deployment were NOT performed or verified.** See "Implemented vs mocked" and `docs/RISK_REGISTER.md`.

## Run locally
```bash
npm install
cp .env.example .env        # fill in keys (see below); never commit .env
npm start                   # http://localhost:3000  (embedded Postgres via PGlite, data in ./.data)
npm test                    # full suite (≈6–7 min; each test boots a fresh Postgres)
npm run typecheck
```
Set `DATABASE_URL` to use a real PostgreSQL (migrations in `migrations/` run automatically).
To run the whole test suite on a real PostgreSQL server instead of PGlite: `docker run -d --name vested-pg -e POSTGRES_PASSWORD=testpw -p 55432:5432 postgres:16`, then `TEST_DATABASE_URL=postgres://postgres:testpw@localhost:55432/postgres npm test` (each test gets a throwaway database, dropped afterwards).

## Stripe sandbox setup (assigned account)
1. Use **test-mode** keys only (the app refuses to boot with a non-`sk_test_`/`rk_test_` key).
2. `STRIPE_SECRET_KEY=sk_test_…` in `.env`, then `npm run stripe:setup` — creates (idempotently) meter `vested_earned_cents` (SUM), a product and a $0.01/unit metered monthly price.
3. Create a webhook endpoint `https://<public-url>/api/stripe/webhook` (or `stripe listen --forward-to localhost:3000/api/stripe/webhook`) subscribed to: `checkout.session.completed`, `checkout.session.expired`, `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.created|updated|deleted`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`.
4. `npm run stripe:integration` runs a live check (catalog, customer + test clock, meter event, duplicate identifier, summaries). **Run it and read the output before claiming metering works.**
5. Confirm with the mentor that **Billing Meters** (implemented) rather than Metronome is expected.
6. Test cards: `4242 4242 4242 4242` (success), `4000 0000 0000 0341` (attaches, then fails charges → exercises payment-failure flow), `4000 0025 0000 3155` (3DS).

## AI investigator
`ANTHROPIC_API_KEY` + optional `AI_MODEL` (default `claude-sonnet-5-5`). Without a key the "Run AI investigation" button returns a 503 — there is deliberately **no canned fallback report**.

## Deploy (free: Render + Neon + Gemini + Stripe sandbox)
`render.yaml` is a free-tier blueprint (the image was built and booted locally in production mode against Postgres: health OK, demo start OK, ~165 MB RAM).
1. **Neon** (neon.tech, free, no card): create a project, copy the connection string -> `DATABASE_URL`. A database is required on Render free (embedded PGlite needs ~545 MB > 512 MB).
2. **Render** (render.com, free): New -> Blueprint -> this repo. Fill `PUBLIC_URL` (`https://<service>.onrender.com`), `DATABASE_URL`, `STRIPE_SECRET_KEY` (`sk_test_` only), `LLM_API_KEY` (free Gemini key), and a placeholder `STRIPE_WEBHOOK_SECRET`.
3. **Stripe webhook**: create an endpoint `PUBLIC_URL/api/stripe/webhook` (events listed above) in the Stripe *test* dashboard; put its signing secret into Render's `STRIPE_WEBHOOK_SECRET` and redeploy.
4. Free instances sleep after ~15 min idle (first request wakes in ~50 s). Open the site once before presenting, or ping `/api/health` every 10 min with a free monitor (UptimeRobot).

## Demo reset
`POST /api/demo/reset` (DEMO_MODE only) truncates all app tables and re-seeds orgs/users/repo; or delete `./.data`. Stripe sandbox objects are not deleted (customers are created per agreement). No manual DB edits are ever needed.

## 90-second demo walkthrough
1. **Landing** → *Open the demo*. Sign in as **Ada** (agency admin) → *New agreement* → the form is pre-filled with the Northstar scenario ($3,000, PR-214, commit `df322e8e`, dual tech-lead reviewers Grace + Marcus) → *Create* → *Accept as agency*. (0:15)
2. Switch user → **Priya** (client admin) → open the agreement → *Accept as client* → **Authorize payment method · Stripe Checkout** → pay with `4242…`. Return to Vested: the page waits for the signed webhook, then shows payment `AUTHORIZED`. (0:35)
3. Orange **DEMO CONTROLS**: *Deploy accepted commit to production* → *Advance through day 10*: a SEV2 incident opens and days 10+ turn amber (paused for this change only). (0:45)
4. *Advance through day 13* (remediation deployed, incident resolved with verified checks). Open **INC-001** → *Run AI investigation*: source-linked finding (expected: `src/pricing.ts` lines ~33–36, `>` vs `>=` — depends on the live model), failing test, logs, deployment sequence, competing hypotheses, confidence — every citation validated. (1:05)
5. Sign in as **Grace** → *Confirm covered defect* (one approval ≠ done) → **Marcus** → *Confirm*. Days 10–12 turn red-striped (excluded). (1:15)
6. *Advance to end of period* → *Send usage to Stripe now*: ledger **$2,700**, 27 meter events, reconciliation matches; *Generate preview* (labelled "not a charge"); *Advance Stripe test clock (+32d)*; wait for the `invoice.paid` webhook → days flip to **PAID**; open the customer/invoice in the Stripe Dashboard. (1:30)

## Implemented vs mocked
| Area | Status |
|---|---|
| Pricing engine, UTC windows, health states, day state machine, audit log, append-only ledger, DB-enforced cap | ✅ implemented, unit + DB tested |
| Agreement versioning, dual acceptance, immutable terms, activation gate (accept + verified payment + matching deployment) | ✅ tested |
| Incident pausing scoped per change; human adjudication (dual / named reviewer), reviewer revocation, credits | ✅ tested |
| AI investigation: prompt, redaction, forced-tool output, evidence validator, injection fencing | ✅ code + validator tested with a **scripted** LLM; ⚠️ real-model run **not performed** |
| Stripe: catalog, Checkout, webhooks (signature, idempotency, out-of-order), outbox, meter events, reconcile, preview, credit note, setup-session recovery, test clock | ✅ implemented; tested against **FakeStripe**; ⚠️ **never run against Stripe** |
| Real sandbox payment verified by webhook / invoice paid / Dashboard match | ❌ **not verified** |
| Public deployment | ❌ **not deployed** |
| Production monitoring, CI, deployment events, repository | 🟡 **fixtures** (seeded repo `northstar-billing`, `DEMO_FIXTURE` telemetry) |
| Auth | 🟡 demo personas only |
| Multi-agency Stripe onboarding / Connect / escrow / payouts | ❌ deliberately not built |
| Email/Slack notifications, file upload, GitHub App, multi-currency | ❌ not built (in-app notifications only) |
