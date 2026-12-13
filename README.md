# Vested — Code earns its fee.

Reliability-earned billing for AI-first software agencies. Each production change gets a 30-day reliability agreement; a healthy UTC day earns 1/30 of the agreed maximum, a confirmed covered-defect day is never billed, and earned usage is metered to Stripe and invoiced monthly.

**Live demo:** https://vested-dlow.onrender.com (Render free tier + Neon Postgres; sleeps when idle, the first request can take ~50 s). Stripe is **test mode only**.

> **Status.** The billing engine, tenant isolation, webhooks, outbox, evidence validator and UI are implemented and covered by 137 automated tests. The AI investigator has been run against a real model (Gemini) and the Stripe flow against the real sandbox (meter, price, a collected $2,700 invoice, a declined-card path). The app is deployed publicly. Still **not** verified: a real browser Checkout entry of the test card followed by live `invoice.paid` delivery to the public URL. See "Implemented vs mocked" and `docs/RISK_REGISTER.md`.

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
2. `STRIPE_SECRET_KEY=sk_test_…` in `.env`, then `npm run stripe:setup` — creates (idempotently) meter `vested_earned_cents` (SUM), a product and one metered monthly price per currency (USD, EUR, GBP at 1 minor unit per meter unit).
3. Create a webhook endpoint `https://<public-url>/api/stripe/webhook` (or `stripe listen --forward-to localhost:3000/api/stripe/webhook`) subscribed to: `checkout.session.completed`, `checkout.session.expired`, `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.created|updated|deleted`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`.
4. `npm run stripe:integration` runs a live check (catalog, customer + test clock, meter event, duplicate identifier, summaries). **Run it and read the output before claiming metering works.**
5. Test cards: `4242 4242 4242 4242` (success), `4000 0000 0000 0341` (attaches, then fails charges → exercises payment-failure flow), `4000 0025 0000 3155` (3DS).

## AI investigator
Works with any of:
- **Gemini (free):** `LLM_API_KEY` (from aistudio.google.com/apikey), `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`, `LLM_MODEL=gemini-3.5-flash`. Used when `ANTHROPIC_API_KEY` is empty. Transient 429/500/503 are retried with backoff.
- **Anthropic:** `ANTHROPIC_API_KEY` + optional `AI_MODEL` (default `claude-sonnet-5-5`).

Without any key the "Run AI investigation" button returns a 503: there is deliberately **no canned fallback report**. The model only advises: every citation (commit, file and lines, test, log, deployment) is re-checked by the backend against retrieved evidence, injection-like text in evidence is ignored and reported, at least two competing hypotheses are requested, and displayed confidence is capped. Only the owning agency can run it; the contractual decision stays with the human reviewers.

## Deploy (free: Render + Neon + Gemini + Stripe sandbox)
`render.yaml` is a free-tier blueprint (the image was built and booted locally in production mode against Postgres: health OK, demo start OK, ~165 MB RAM).
1. **Neon** (neon.tech, free, no card): create a project, copy the connection string -> `DATABASE_URL`. A database is required on Render free (embedded PGlite needs ~545 MB > 512 MB).
2. **Render** (render.com, free): New -> Blueprint -> this repo. Fill `PUBLIC_URL` (`https://<service>.onrender.com`), `DATABASE_URL`, `STRIPE_SECRET_KEY` (`sk_test_` only), `LLM_API_KEY` (free Gemini key), and a placeholder `STRIPE_WEBHOOK_SECRET`.
3. **Stripe webhook**: create an endpoint `PUBLIC_URL/api/stripe/webhook` (events listed above) in the Stripe *test* dashboard; put its signing secret into Render's `STRIPE_WEBHOOK_SECRET` and redeploy.
4. Free instances sleep after ~15 min idle (first request wakes in ~50 s). Open the site once before presenting, or ping `/api/health` every 10 min with a free monitor (UptimeRobot).

## Demo data
Each **Start demo** creates an isolated visitor space (its own orgs, people, repo and agreement), so visitors never share state and no global reset is needed. Locally you can also delete `./.data`. Stripe sandbox objects are not deleted (a customer is created per agreement).

## Demo walkthrough
1. **Landing** → *Start demo*. You enter as **Priya** (client admin) on an agreement already accepted by both sides.
2. **Authorize payment method · Stripe Checkout** → pay with `4242 4242 4242 4242` (any future expiry, any CVC). Back in Vested the page waits for the signed webhook, then shows payment `AUTHORIZED`.
3. Orange **DEMO CONTROLS**: *Deploy accepted commit to production* → *Advance through day 10*: a SEV2 incident (INC-001, EUR checkout amount mismatch) opens and the affected days turn amber (paused for this change only).
4. Switch to **Ada** (agency) via *Viewing as* → open **INC-001** → *Run AI investigation*: source-linked finding (`src/pricing/convert.ts` lines 40-42, `Math.floor` instead of rounding), failing test, logs, deployment sequence, competing hypotheses, missing evidence, capped confidence, injection attempt flagged. Every citation is marked verified.
5. Sign in as **Grace** (agency tech lead) → *Confirm covered defect* (one approval is not enough) → **Marcus** (client tech lead) → *Confirm*. The affected days turn red-striped (excluded).
6. *Fix deployed*, then advance to the end of the period.
7. **Close and charge** (locked until the window is over, no incident is undecided, and Stripe's meter count equals the ledger): **$2,700** is charged once, and days flip to **PAID** only after the matching `invoice.paid` webhook.

## Implemented vs mocked
| Area | Status |
|---|---|
| Pricing engine (exact R2 split, remainder to first days), UTC windows, health states, day state machine, audit log, append-only ledger, DB-enforced cap | ✅ implemented, unit + DB tested |
| Agreement versioning, dual acceptance, immutable terms, activation gate (accept + verified payment + matching deployment) | ✅ tested |
| Incident pausing scoped per change; human adjudication (dual / named reviewer), reviewer revocation, credits | ✅ tested |
| UNKNOWN-day (no telemetry) reviewer routing with 7-day escalation to a single reviewer | ✅ tested |
| AI investigation: prompt, redaction, forced-tool output, evidence validator, injection fencing | ✅ tested with a scripted LLM **and run against real Gemini** (validated report, competing hypotheses, injection flagged) |
| Stripe: catalog, Checkout, webhooks (signature, idempotency, out-of-order), outbox, meter events (`vested_<agreement>_<day>`), count gate, Close and charge | ✅ implemented; tested against FakeStripe **and the real sandbox** ($2,700 invoice collected; declined card leaves the invoice open; Checkout session creation) |
| Public deployment (Render free + Neon + Gemini) | ✅ live; health and Start demo verified |
| Real browser Checkout entry of the test card + live `invoice.paid` webhook to the public URL | 🟡 not yet verified end to end |
| Production monitoring, CI, deployment events, repository | 🟡 **fixtures** (seeded repo `northstar-billing`, labelled simulated telemetry) |
| Auth | 🟡 demo personas only (switching is a demo interaction, not authentication) |
| 7-day escalation of coverage votes: one tech lead voted, the other silent for 7 days after the incident is resolved -> the single vote stands (a genuine disagreement is never escalated) | ✅ tested |
| Separate named backup reviewer | ❌ not built |
| Load / race test and XSS scan against the deployed build | ❌ not done (XSS escaping and tenant isolation are covered by tests) |
| Multi-agency Stripe onboarding / Connect / escrow / payouts | ❌ deliberately not built |
| Multi-currency billing (USD / EUR / GBP) | ✅ implemented: currency fixed in the signed terms, matching Stripe price, fail-closed on any currency mismatch; tested against FakeStripe and live on the sandbox (EUR subscription + meter event → EUR invoice preview) |
| Email/Slack notifications, file upload, GitHub App, FX conversion | ❌ not built (in-app notifications only) |
