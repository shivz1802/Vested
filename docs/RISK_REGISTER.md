# Vested — Risk Register & Known Limitations

Severity: H/M/L. Status: **Open** = not mitigated in this MVP.

| # | Risk / limitation | Sev | Status / mitigation |
|---|---|---|---|
| R1 | **No live Stripe verification was possible in the build environment** (no sandbox key). The Stripe integration (catalog, Checkout, meter events, preview, test clock, credit notes, webhooks) is implemented against SDK v23.3 types and exercised in tests only through `FakeStripe`. Behaviours I could not confirm: exact duplicate-`identifier` response, meter-event timestamps on a test-clock customer, `invoices.createPreview` shape for metered lines, whether test-clock invoices reach `paid` inside a demo, meter-adjustment eligibility window. | H | **Open.** `npm run stripe:integration` runs a live check once `STRIPE_SECRET_KEY` is set. Do not claim J/K/L until run. |
| R2 | Billing Meters vs Metronome not confirmed with the assigned account/mentor | M | Open. Gateway isolated in one file (ARCHITECTURE §5). |
| R3 | AI investigator not run against the real model here (no `ANTHROPIC_API_KEY`). Tests use a scripted LLM. The prompt, tool schema and validator are tested; model behaviour (e.g. quality of citations) is not. | H | Open. Validator makes bad output harmless (rejected), but a run is needed to know the demo path produces a *valid* report. |
| R4 | Demo auth only (cookie-signed personas, no passwords). | H for production | Accepted for the hackathon; `DEMO_MODE=false` removes it and then no login exists. Real SSO/OIDC required. |
| R5 | Single-agency Stripe demonstration. No multi-agency onboarding, no Connect. Real multi-tenant requires agency-owned Stripe accounts approved by Stripe. | M | By design; documented. |
| R6 | **Telemetry, CI results, deployments and repository are fixtures.** No GitHub App, no real monitoring integration; `source` of every observation is `DEMO_FIXTURE`. | M | By design. Production monitoring is **not** integrated. |
| R7 | Evidence is not cryptographically attested; a malicious agency could submit false telemetry in a real deployment. | H for production | Open. Needs signed collector / client-controlled telemetry. |
| R8 | Quorum cannot be changed after an incident without an amendment; a permanently unavailable named reviewer or a split dual-lead vote leaves days `UNDER_REVIEW` indefinitely (by design: never silently charged). No escalation/timeout workflow. | M | Open. |
| R9 | Credit workflow for already-invoiced days issues a Stripe credit note against the latest finalized invoice; line-level allocation, tax and multi-invoice splits are not handled. Credit/adjustment paths are tested only with the fake. | M | Open. |
| R10 | Meter events for a customer aggregate on Stripe by customer; per-agreement attribution relies on one customer per agreement. A client with many agreements gets many Stripe customers. | L | Accepted. |
| R11 | In-memory rate limiter (per instance), no CSRF token (mitigated by `SameSite=Lax` + JSON-only mutating routes), no account lockout. | M | Open for production. |
| R12 | `DEMO_MODE` reset truncates every table including the append-only ones (TRUNCATE bypasses row triggers). | L | Demo-only endpoint (404 when demo mode is off). |
| R13 | Notifications are DB rows shown in the UI; no email/Slack delivery. | L | Open. |
| R14 | Reviewer eligibility for DUAL mode is enforced at agreement creation (one lead from each party); a lead's *org membership* later changing is handled via revocation, not via alerts. | L | Open. |
| R15 | Health model is a daily rollup of observations (error rate, p95, checks). No SLO burn-rate, no partial-day pro-rating: any positive overlap excludes the whole day (stated in terms). | L | By design. |
| R16 | Terms-hash acceptance is server-recorded; no e-signature / legal-grade evidence. Not legal advice; contract language is illustrative. | M | Open. |
| R17 | PGlite is used when `DATABASE_URL` is empty; it is single-connection and suited to demos/tests, not production load. | M | Set `DATABASE_URL` for any real deployment. |
| R18 | **No public deployment was produced** (no hosting credentials; brief forbids changing production credentials/pushing without authorization). | H | Open. See README "Deploy". |

## Controls verified by automated tests
Prompt-injection text in repo README/commit message is fenced and cannot alter validation or billing; secrets are redacted at ingest, in the model input, in model output and at serve time; cross-tenant reads return 404; client/agency-only controls are enforced; Stripe/webhook secrets absent from all API responses; no `innerHTML` in the UI and CSP forbids inline script; no upload or outbound-URL endpoints exist (no SSRF surface).
