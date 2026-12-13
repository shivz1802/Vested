# Vested — Implementation Plan (as executed)

Greenfield repo; plan ordered by the brief's P0/P1 priorities. ✅ = done and tested, 🟡 = done but only against fakes/fixtures, ❌ = not done.

## P0
| Step | Deliverable | Status |
|---|---|---|
| 1 | Architecture + schema (`migrations/001_init.sql`), triggers for immutability and cap | ✅ |
| 2 | Pure domain: pricing, UTC windows, health, state machine, quorum | ✅ unit tests |
| 3 | Agreement lifecycle: propose, accept, amend (versioned), activation gate, deployment recording | ✅ |
| 4 | Accrual engine + append-only ledger + transactional outbox | ✅ incl. concurrency test |
| 5 | Incident model (scoped pausing), remediation verification, human adjudication, credits | ✅ |
| 6 | AI investigator + evidence validator + redaction | 🟡 scripted LLM only; real-model run pending an API key |
| 7 | Stripe: catalog, Checkout, signed idempotent webhooks, meter events, preview, reconcile, recovery | 🟡 FakeStripe only; live run pending a sandbox key |
| 8 | HTTP API: auth, tenant-scoped routes, rate limit, headers | ✅ HTTP tests |
| 9 | UI: landing, dashboard, agreement creation, client view, timeline, incident/AI, adjudication, billing, audit | ✅ built; ⚠️ not exercised in a browser in this session (JS syntax-checked, served, API-driven tests only) |
| 10 | Deployment (Dockerfile, render.yaml) | 🟡 artifacts only; ❌ not deployed |
| 11 | End-to-end test of the $2,700 scenario | ✅ DB-level e2e; ❌ not against live Stripe |

## P1
Reviewer roles ✅ · audit timeline ✅ · recovery & reconciliation ✅ (outbox leases, `reconcile`) · UI polish ✅ (custom ledger-paper design).

## Cut (per brief)
Connect onboarding, deployment integrations, GitHub App, arbitrary repo execution, multi-currency, analytics, automated adjudication, multi-LLM orchestration.

## Key decisions / conservative assumptions
1. **Adjudication happens after the incident is resolved with verified remediation** (so affected days are known); the demo order is therefore: incident (day 10) → AI report → remediation (day 13) → reviewers decide → continue.
2. A day is affected by an incident if the half-open incident interval overlaps it for any positive duration. The demo incident starts at day-10 start and is fixed at day-13 start ⇒ exactly days 10–12 ⇒ $2,700.
3. Unknown/unhealthy days without an incident stay `PENDING` and are never billed.
4. One Stripe Customer + subscription per agreement for exact meter attribution.
5. Stripe meter timestamps = real submission time (always within Stripe's window); original earning date is kept in `billing_ledger.earned_for_day`.
6. Active agreements cannot amend fee, commit or deployment id (earned values never rewritten).
7. Billing Meters chosen over Metronome pending mentor confirmation.
