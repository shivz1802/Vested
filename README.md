# Vested — Code earns its fee.

[![ci](https://github.com/shivz1802/Vested/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/shivz1802/Vested/actions/workflows/ci.yml)

Reliability-earned billing for AI-first software agencies. Each production change gets a 30-day reliability agreement; a healthy UTC day earns 1/30 of the agreed maximum, a confirmed covered-defect day is never billed, and earned usage is metered to Stripe and invoiced monthly.

**Live demo:** https://vested-dlow.onrender.com (Render free tier + Neon Postgres; sleeps when idle, the first request can take ~50 s). Stripe is **test mode only**.

> **Status.** The billing engine, tenant isolation, webhooks, outbox, evidence validator, multi-currency billing, named backup reviewers, magic-link sign-in, the GitHub deploy signal, email/Slack notifications and the UI are implemented and covered by 215 automated tests, run in CI on PGlite and on PostgreSQL 16 (including race and XSS tests). The full flow has been run **end to end on the public deployment** in EUR: browser Stripe Checkout with the test card, signed webhooks to the public URL, 27 meter events, Stripe preview in sync with the ledger, Close and charge, and a **€2,700.00 EUR invoice paid** and reconciled via the verified `invoice.paid` webhook. The AI investigator runs against a real model (Gemini). Monitoring data and the demo repository are labelled fixtures. See "Implemented vs mocked" and `docs/RISK_REGISTER.md`.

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

Load test (**local only**, never against the deployed URL): start a local production build (`NODE_ENV=production DEMO_MODE=true SESSION_SECRET=<32+ chars> DATABASE_URL=<local Postgres> npm start`), then `npx tsx src/scripts/load-local.ts http://127.0.0.1:3000 50 20`. The script refuses any non-localhost target. Expect 2xx up to the per-IP rate limit (300/min) and fast 429s beyond it; any 5xx is a bug.

## Optional integrations (each switches itself off, with a log line, when its key is missing)
| Feature | Env vars | Without them |
|---|---|---|
| Magic-link sign-in + email notifications (Resend) | `RESEND_API_KEY`, `EMAIL_FROM` | Production: real sign-in off, demo only. Dev: links printed to the console |
| GitHub deploy signal | `GITHUB_WEBHOOK_SECRET` (repo webhook → `PUBLIC_URL/api/github/webhook`, events *Deployments* + *Deployment statuses*) | Webhook answers 503 |
| GitHub reconciliation + evidence | `GITHUB_TOKEN` (fine-grained, read-only *Deployments* + *Contents*) | No daily reconciliation, no GitHub file fetch |
| Slack | Per-org webhook in the dashboard, or `SLACK_WEBHOOK_URL` as default | Slack only for orgs that saved a webhook |

Roles: client admin authorizes payment; agency admin proposes and amends; either admin accepts and can Close and charge; only the seated reviewers vote (a named backup takes the seat if the primary has not decided 3 UTC business days after the fix). *Viewing as* and the demo controls work only inside demo sessions.

## Stripe sandbox setup (assigned account)
1. Use **test-mode** keys only (the app refuses to boot with a non-`sk_test_`/`rk_test_` key).
2. `STRIPE_SECRET_KEY=sk_test_…` in `.env`, then `npm run stripe:setup` — creates (idempotently) meter `vested_earned_cents` (SUM), a product and one metered monthly price per currency (USD, EUR, GBP at 1 minor unit per meter unit).
3. Create a webhook endpoint `https://<public-url>/api/stripe/webhook` (or `stripe listen --forward-to localhost:3000/api/stripe/webhook`) subscribed to: `checkout.session.completed`, `checkout.session.expired`, `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.created|updated|deleted`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`. The secret printed by `stripe listen` is different from a Dashboard endpoint's secret: use the CLI one only locally, and the endpoint's own one on the deployed app.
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

## Deploys
Push to `main` → GitHub Actions CI (`.github/workflows/ci.yml`: typecheck, the full suite on embedded PGlite, and the full suite on a PostgreSQL 16 service, in parallel) → Render deploys **only if every check is green** (`autoDeployTrigger: checksPass` on branch `main` in `render.yaml`). A red CI run means nothing is deployed. Render then waits for `/api/health` to answer before switching traffic. Migrations run on boot and are additive only, so each deploy is safe on its own. CI never sees Stripe or LLM secrets: tests use the fake gateway and a scripted model.

## Demo data
Each **Start demo** creates an isolated visitor space (its own orgs, people, repo and agreement), so visitors never share state and no global reset is needed. Locally you can also delete `./.data`. Stripe sandbox objects are not deleted (a customer is created per agreement).

## Demo walkthrough (about 10 minutes; use one browser tab and click each button once)
1. **Landing** → choose **Billing currency** (USD / EUR / GBP) → *Start demo*. You enter as **Priya** (client admin) on an agreement already accepted by both sides (€3,000 cap = €100/day in EUR).
2. **Authorize payment method · Stripe Checkout** → the consent text shows the cap in the agreement's currency → pay with `4242 4242 4242 4242` (any future expiry, any CVC). Back in Vested the page waits for the signed webhook, then shows payment `AUTHORIZED`.
3. **DEMO CONTROLS**: *Deploy accepted commit to production* → *Skip to day 10*: a SEV2 incident (INC-001, EUR checkout amount mismatch) opens and the following days are paused for this change only.
4. **Incidents** tab → **INC-001** → *Run AI investigation*: source-linked finding (`src/pricing/convert.ts` lines 40-42, `Math.floor` instead of rounding), failing test, logs, deployment sequence, competing hypotheses, missing evidence, capped confidence, injection attempt flagged. Every citation is re-checked by the backend.
5. Back on the agreement: *Skip 1 day* ×3 → *Fix deployed*. This resolves the incident, so the affected days are known (D10–D12). Reviewers can only decide **after** the fix.
6. On the incident page use **Viewing as** → **Grace** (agency tech lead) → *Confirm covered defect* (one approval is never enough) → **Viewing as** → **Marcus** (client tech lead) → *Confirm*. Days 10–12 become excluded (€300).
7. *Skip to end* → *Send usage to Stripe now* → wait ~90 s (Stripe aggregates meter events asynchronously) → **Billing & Stripe** → *Generate preview*: €2,700.00, in sync.
8. **Close and charge** (locked until the window is over, nothing is undecided, and Stripe's meter count equals the ledger) → the page updates by itself to **Paid ✓ €2,700.00**, set only by the matching verified `invoice.paid` webhook. The invoice appears in the Stripe Dashboard in the agreement's currency.

Use **Viewing as** (agreement and incident pages) to act as Ada, Priya, Grace or Marcus (Kofi and Lena are the named backup reviewers). The header link inside a demo is **Leave demo**: it ends the demo session (the global personas on the login page cannot see a visitor's agreement).

## Troubleshooting the live demo
| Symptom | Cause / fix |
|---|---|
| First load is slow or the page is blank | Render free instance waking up or redeploying: wait, then refresh. |
| "agreement not found" | Another tab clicked *Start demo* (one session cookie per browser). Keep one tab and start again. |
| Payment stays on "Waiting for Stripe's signed webhook" | Stripe Dashboard → Webhooks → *Event deliveries*. A 400 means `STRIPE_WEBHOOK_SECRET` is not this endpoint's signing secret; fix it in Render, redeploy, then *Resend* the failed `checkout.session.completed`. |
| Close is locked: "Waiting for Stripe to count" | Normal metering lag; wait 1–2 minutes and refresh. Vested never charges on a partial count. |
| Grace/Marcus vote buttons missing | The incident is still open: click *Fix deployed* first. |

## Implemented vs mocked
| Area | Status |
|---|---|
| Pricing engine (exact split, remainder to first days), UTC windows, health states, day state machine, audit log, append-only ledger, DB-enforced cap | ✅ implemented, unit + DB tested |
| Agreement versioning, dual acceptance, immutable terms, activation gate (accept + verified payment + matching deployment) | ✅ tested |
| Incident pausing scoped per change; human adjudication (dual / named reviewer), reviewer revocation, credits | ✅ tested |
| Named backup reviewer in the signed terms; hand-off after 3 UTC business days, audited; activation blocked without one | ✅ tested (legacy agreements keep the old behaviour) |
| 7-day escalation of coverage votes; UNKNOWN-day reviewer routing | ✅ tested |
| AI investigation: prompt, redaction, forced-tool output, evidence validator, injection fencing | ✅ tested with a scripted LLM **and run against real Gemini** |
| Stripe: catalog, Checkout, webhooks (signature, idempotency, out-of-order, concurrent duplicates), outbox, meter events, count gate, Close and charge | ✅ tested against FakeStripe **and the real sandbox**; €2,700.00 EUR invoice paid on the public URL |
| Multi-currency billing (USD / EUR / GBP) | ✅ tested and live |
| Sign-in: email magic link (single use, 15 min), expiring httpOnly sessions, CSRF tokens, role + tenant checks | ✅ tested; 🟡 live only once `RESEND_API_KEY` is set (otherwise demo only) |
| GitHub deploy signal: signed webhook, production + accepted commit only, daily reconciliation, GitHub-sourced evidence | ✅ tested with recorded payloads; 🟡 not yet connected to a real repository |
| Notifications: in-app, email (Resend), Slack, via an outbox, per-org channels, link-only messages | ✅ tested with fake transports; 🟡 email/Slack need their keys |
| Race tests (Skip day / Send usage / Close, duplicate webhooks, simultaneous votes), XSS tests, local load script | ✅ in the suite / `src/scripts/load-local.ts` (local only) |
| CI + deploys | ✅ GitHub Actions on every PR and push; Render deploys `main` only when checks pass |
| Production monitoring (health observations) and the demo repository | 🟡 **fixtures**, labelled simulated |
| Multi-agency Stripe onboarding / Connect / escrow / payouts / FX conversion | ❌ deliberately not built |
