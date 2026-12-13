# Vested — Architecture

## 0. Repository inspection result
The repository was **empty** (no framework, schema, routes, auth, AI or Stripe code, no tests, CI, deployment config or pre-existing security issues). Everything here is new; nothing was overwritten. Environment findings: Node 22, no Docker daemon, no Stripe/Anthropic keys, no psql.

## 1. Stack and why
| Concern | Choice | Reason |
|---|---|---|
| Runtime | Node 22 + TypeScript (tsx), Express 5 | Small, one process, easy to deploy anywhere |
| DB | PostgreSQL (`pg`) in deployment; **PGlite** (real Postgres compiled to WASM) when `DATABASE_URL` is empty and in all tests | Same SQL, triggers, partial unique indexes and transactions everywhere; no Docker needed |
| Validation | zod at every HTTP boundary and for AI output | Typed contracts |
| Stripe | Official `stripe` SDK v23.3 (pins API `2026-11-18.endive`), **Billing Meters** | Matches the event guide; Metronome not used (see §5) |
| AI | `@anthropic-ai/sdk`, one forced tool call (`submit_investigation_report`), model `claude-sonnet-5-5` (env `AI_MODEL`) | Structured output, nothing the model emits is executed |
| UI | Vanilla ES module SPA, DOM builder, **no `innerHTML`**, CSP `script-src 'self'` | Stored-XSS resistant by construction |

## 2. Module map
```
src/domain/      PURE logic, no I/O:  pricing (allocation, UTC windows, overlap), health (HEALTHY/UNHEALTHY/UNKNOWN),
                 states (day state machine), adjudication (quorum), terms (zod + canonical hash)
src/services/    DB-backed rules:     agreements (propose/amend/accept/activate/deploy), accrual (engine + ledger + outbox write),
                 incidents, reviews (human adjudication, credits), billing (checkout, outbox worker, reconcile, preview),
                 webhooks (signature, idempotent processing), demo (simulation – DEMO MODE only)
src/ai/          redact, schema, investigator (prompt + bundle), validator (evidence verification), llm (Anthropic adapter)
src/stripe/      gateway interface, RealStripe (SDK), FakeStripe (tests; real signature code path)
src/server/      Express app: auth, tenant-scoped routes, rate limit, headers, raw-body webhook
migrations/      001_init.sql (23 domain tables + notifications/app_settings/checkout_sessions/repo_commits/repo_files)
public/          SPA
```
**AI reasoning and financial calculation never share a code path.** `ai/*` has no import of `services/accrual|billing|reviews`; the investigator writes only `ai_investigations`. Billing state is changed solely by `services/*` from human decisions, telemetry, and Stripe webhooks.

## 3. Data model highlights (PostgreSQL)
* **Immutability by trigger**: `agreement_versions`, `agreement_acceptances`, `review_decisions`, `incident_evidence`, `billing_ledger`, `audit_log` reject UPDATE/DELETE (`forbid_mutation`).
* **Cap enforced in the database**: a `BEFORE INSERT` trigger on `billing_ledger` rejects any accrual that would take net accruals above the agreement's maximum fee.
* **Unique constraints** — agreement version `(agreement_id, version)`; contract day `(agreement_id, day_index)`; evidence `(incident_id, kind, ref_key)`; review `(incident_id, agreement_id, reviewer)`; webhook `event_id` PK; meter `identifier` (permanent, independent of Stripe's rolling dedup window); outbox↔ledger `ledger_id UNIQUE`; one ACCRUAL and one REVERSAL/CREDIT per `(day, generation)`.
* **Tenant isolation**: agreements carry `agency_org_id`/`client_org_id`; every read goes through `getAgreementFor` (membership or designated-reviewer check) and returns 404 (never 403) to non-parties. Incidents are visible to the owning agency, the client party of a linked agreement, and designated reviewers only.
* Money is `integer` cents everywhere. Time is `timestamptz`, all windows UTC.

## 4. Core flows
**Agreement lifecycle** `PROPOSED → ACCEPTED → ACTIVE → COMPLETED`. Activation (`tryActivate`) needs ALL of: both parties accepted the effective version; `payment_status=AUTHORIZED` set only by a verified `checkout.session.completed` webhook (the subscription is re-retrieved from Stripe and must be active with a default payment method); a production `initial` deployment of the *accepted* SHA with the agreed deployment id, **timestamped after** both acceptance and payment authorization. Mismatched SHAs are recorded and never activate. On activation, 30 `contract_days` are created from 24h UTC windows anchored on the deployment instant, with amounts from `allocateDaily` (cumulative-floor method ⇒ exact sum, ≤1¢ spread).

**Daily accrual** (`runAccrual(asOf)`, row-locked per agreement): sync incident pauses → for each closed day evaluate health from observations + deployment history. HEALTHY ⇒ `PROVISIONALLY_HEALTHY`, then `BILLABLE` after the grace window; UNHEALTHY/UNKNOWN ⇒ stays `PENDING` (never billed). `BILLABLE` is a single transaction: state change + `billing_ledger` ACCRUAL + `transactional_outbox` row. Every transition goes through `transition()` (state-machine check + optimistic `WHERE state=…` + audit row), so concurrent workers cannot double-charge.

**Incident → adjudication**: an incident pauses only agreements that are ACTIVE on that repo, whose agreed services include the failing service, whose severity qualifies, and whose change was live at incident start. Days overlapping the incident (half-open) become `INCIDENT_PAUSED`; unsent accruals are reversed (REVERSAL entry + outbox cancelled). An incident can only be closed with a remediation deployment **and** a passing post-deploy check. Reviewers (dual tech leads, or a named independent reviewer, fixed in the agreement) decide only after resolution. `CONFIRMED_COVERED_DEFECT` ⇒ `EXCLUDED_CONFIRMED_DEFECT` (terminal); `NOT_COVERED` ⇒ `BILLABLE_AFTER_REVIEW` (new accrual, original earning date preserved, Stripe timestamp = submission time); disagreement ⇒ `UNRESOLVED`, days stay `UNDER_REVIEW`. A defect confirmed after usage was sent ⇒ `CREDITED` + CREDIT ledger entry + outbox `METER_ADJUSTMENT` (cancel while Stripe permits) or `CREDIT_NOTE` (after invoicing). Revoking a reviewer re-evaluates quorum: their signature stops counting.

**AI investigation**: bundle = incident metadata + agreement definition + every commit diff + numbered files at each deployed commit + deployment history + tests/logs/metrics, all *redacted* (Stripe keys, webhook secrets, API keys, JWTs, DB URLs, `password=`…) and fenced in `<evidence …>` tags; system prompt declares them untrusted data. One forced tool call returns JSON. The **validator** then checks: schema; every commit SHA ∈ this incident's repository evidence; file exists at that commit; line range valid; every test/log/deployment id exists in this incident's evidence; the cited commit was deployed when the incident started; attribution to the covered change needs a citation; high confidence without competing hypotheses / support / with declared missing evidence is capped to 0.5; `human_review_required` is forced true; secrets in output are redacted. Invalid ⇒ `REJECTED_INVALID_EVIDENCE` (the report is not stored or shown). Timeout/invalid JSON ⇒ `FAILED` with no fabricated content. Confidence is displayed as informational only and is never an input to billing.

**Stripe** (agency's sandbox is the merchant; no Connect/escrow/transfers/payouts):
* `ensureCatalog`: meter `vested_earned_cents` (SUM, value key `value`, customer mapping by `stripe_customer_id`), product, and **one metered monthly price per currency** (USD/EUR/GBP, `unit_amount` 1 = one minor unit, `lookup_key` `vested_earned_<cur>`), all on the same currency-neutral meter. Each price is verified (currency, meter, unit amount) before use.
* **Multi-currency**: the currency (USD default, EUR, GBP; two-decimal currencies only) is part of the immutable, hashed terms. It is frozen once payment authorization starts, because a Stripe customer can only ever hold one currency. Checkout picks the matching price. The system **fails closed** on any mismatch: a subscription in another currency never authorizes payment (`PAYMENT_CURRENCY_MISMATCH`); an invoice in another currency is never reconciled and never marks anything paid (`INVOICE_CURRENCY_MISMATCH`, `stripe_invoices.currency`); preview reports out of sync; Close stays locked. Amounts in different currencies are never summed (the dashboard groups totals per currency). There is no FX conversion: the client pays in the agreed currency and Stripe settles to the agency's account.
* One Stripe Customer **per agreement** (exact meter attribution), one subscription per agreement, created via hosted Checkout (`mode=subscription`, `payment_method_collection=always`, explicit authorization text).
* **Outbox worker** (every 5 s, also manual): claims rows with `FOR UPDATE SKIP LOCKED` + lease; sends `billing.meterEvents.create` with `identifier = vested_acc_<dayId>_g<gen>` (stable) and the same value as idempotency key; transient error ⇒ exponential backoff, ≥8 attempts ⇒ BLOCKED; permanent error ⇒ REJECTED (earned amount stays in ledger, surfaced in UI); stuck `SENDING` leases are retaken. Row in `stripe_meter_events` with a UNIQUE identifier is the permanent dedup record.
* **Webhooks**: raw body, signature verified with the SDK, event id persisted before processing, `PROCESSED` short-circuits duplicates, failures mark `FAILED` and return 500 so Stripe retries, handlers are idempotent and guard against stale/out-of-order events using the event `created` timestamp. `invoice.paid` is honoured only if the invoice object's `status` is `paid`. Invoice ↔ usage association: invoice period vs meter-event submission timestamps; `ledger_total_cents` vs Stripe line total ⇒ `reconciled`.
* **Preview** (`invoices.createPreview`) is always labelled "not a charge"; stale previews are flagged against the ledger.
* **Failure**: `invoice.payment_failed` ⇒ agreement `REQUIRES_ATTENTION`, client org `payment_health` flagged (new agreements blocked), notifications for both orgs, earned fees untouched; recovery via a Checkout `mode=setup` session; later `invoice.paid` restores.

## 5. Billing Meters vs Metronome
The brief says to confirm with the assigned account/mentor which is enabled. That cannot be done from this environment (no sandbox access). **Billing Meters was implemented** (as in the event guide); no second billing system was built. If the mentor says Metronome is required, only `src/stripe/realGateway.ts` changes — the outbox, ledger and reconciliation are gateway-agnostic.

## 6. Time
Production time is `Date.now()`. DEMO MODE keeps a per-agreement `sim_now` used only by `demoAdvance`/`runAccrual(asOf)`; the UI shows a black "DEMO MODE — simulated product clock" banner, and Stripe timestamps are always real. The background accrual worker only touches agreements with `sim_now IS NULL`.

## 7. Auth
Seeded demo personas with HMAC-signed session cookies (`HttpOnly; SameSite=Lax`). **This is demo authentication, not production auth** (no passwords/SSO); it exists only when `DEMO_MODE=true`. Authorization (tenant membership, party, designated reviewer) is enforced server-side on every route.
