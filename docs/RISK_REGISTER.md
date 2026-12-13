# Vested — Risk Register & Known Limitations

Severity: H/M/L. Status: **Open** = not mitigated in this MVP.

| # | Risk / limitation | Sev | Status / mitigation |
|---|---|---|---|
| R1 | Live Stripe behaviour beyond what was exercised (catalog, Checkout, meter events, preview, Close and charge, webhooks to the public URL were run live; credit notes and test clocks only against the fake). | M | Mitigated: €2,700.00 EUR invoice paid and reconciled on the public deployment. |
| R2 | Billing Meters vs Metronome not confirmed with the assigned account/mentor | M | Open. Gateway isolated in one file (ARCHITECTURE §5). |
| R3 | AI output quality varies by model; ran against Gemini (validated report, injection flagged). | M | Mitigated: the validator re-checks every citation; invalid reports are rejected, never shown. |
| R4 | Sign-in is an email magic link (no SSO/MFA). Without `RESEND_API_KEY` in production only the demo works. Sessions are stateless (12 h) and cannot be revoked early. | M | Partly mitigated: single-use 15-min tokens, httpOnly/SameSite cookies, CSRF tokens, role + tenant checks. |
| R5 | Single-agency Stripe demonstration. No multi-agency onboarding, no Connect. Real multi-tenant requires agency-owned Stripe accounts approved by Stripe. | M | By design; documented. |
| R6 | Telemetry and the demo repository are fixtures. Deployments can now come from a signed GitHub webhook (production + accepted commit only) with daily reconciliation; monitoring is still not integrated. | M | Partly mitigated. Production monitoring is **not** integrated. |
| R7 | Evidence is not cryptographically attested; a malicious agency could submit false telemetry in a real deployment. | H for production | Open. Needs signed collector / client-controlled telemetry. |
| R8 | A silent reviewer: named backup reviewers take the seat after 3 UTC business days (new agreements); one silent lead with one vote escalates after 7 days. A genuine disagreement stays UNRESOLVED until amended. Legacy agreements without backups keep the old behaviour. | L | Mitigated for new agreements. |
| R9 | Credit workflow for already-invoiced days issues a Stripe credit note against the latest finalized invoice; line-level allocation, tax and multi-invoice splits are not handled. Credit/adjustment paths are tested only with the fake. | M | Open. |
| R10 | Meter events for a customer aggregate on Stripe by customer; per-agreement attribution relies on one customer per agreement. A client with many agreements gets many Stripe customers. | L | Accepted. |
| R11 | In-memory rate limiter (per instance), no account lockout. | M | CSRF tokens added on every state-changing request; limiter is per process. |
| R12 | `DEMO_MODE` reset truncates every table including the append-only ones (TRUNCATE bypasses row triggers). | L | Demo-only endpoint (404 when demo mode is off). |
| R13 | Email/Slack delivery depends on Resend / a Slack webhook being configured; delivery is at-least-once (a crash between send and commit can repeat one message). | L | Outbox with dedupe keys and retries; per-org opt-in; link-only messages. |
| R14 | Reviewer eligibility for DUAL mode is enforced at agreement creation (one lead from each party); a lead's *org membership* later changing is handled via revocation, not via alerts. | L | Open. |
| R15 | Health model is a daily rollup of observations (error rate, p95, checks). No SLO burn-rate, no partial-day pro-rating: any positive overlap excludes the whole day (stated in terms). | L | By design. |
| R16 | Terms-hash acceptance is server-recorded; no e-signature / legal-grade evidence. Not legal advice; contract language is illustrative. | M | Open. |
| R17 | PGlite is used when `DATABASE_URL` is empty; it is single-connection and suited to demos/tests, not production load. | M | Set `DATABASE_URL` for any real deployment. |
| R18 | Free-tier hosting (Render + Neon): cold starts, single instance. | M | Deploys only after green CI (`autoDeployTrigger: checksPass`). |

## Controls verified by automated tests
Prompt-injection text in repo README/commit message is fenced and cannot alter validation or billing; secrets are redacted at ingest, in the model input, in model output and at serve time; cross-tenant reads return 404; client/agency-only controls are enforced; Stripe/webhook secrets absent from all API responses; no `innerHTML` in the UI and CSP forbids inline script; no upload or outbound-URL endpoints exist (no SSRF surface).
