# Vested — V2 implementation audit (12 Dec 2026)

Basis: repo read + live Stripe sandbox spike (`scripts/spike-v2.ts`) + `vitest` run. The existing code is the **v1 architecture** (month-end invoicing, Stripe test clock, multi-org login personas, Northstar `>` vs `>=` scenario). V2 changes the product's money path and demo, so most of the demo-facing V2 requirements are not met.

| V2 requirement | Existing implementation | Status | Evidence |
|---|---|---|---|
| 30-day agreement, fixed at signing | Versioned terms, dual acceptance, 30 `contract_days`, window never extends | PASS | migrations/001_init.sql, src/domain/terms.ts |
| R2 exact money, remainder to **first** days | `allocateDaily` uses cumulative-floor: 100000 -> 3333,3333,3334,... (spread); 101 -> 3,3,4,3,3,4... Sum is exact but V2 rule (ten 3334 then twenty 3333) is NOT followed | **FAIL (P0 vs spec)** | src/domain/pricing.ts:10-16 (executed) |
| UNIQUE(agreement_id, day) | `UNIQUE (agreement_id, day_index)` + ledger unique idx + `stripe_meter_events.identifier UNIQUE` | PASS | 001_init.sql:157,237,303 |
| Healthy-day accrual after 24h window | `runAccrual`, grace_hours | PASS (v1 state names) | src/services/accrual.ts |
| State machine | 11 states (v1) not V2's 6; no explicit UNKNOWN->reviewer-within-7-days route | PARTIAL | src/domain/states.ts |
| Incident pause / exclude / release | Scoped per change, tested | PASS | tests/e2e.test.ts |
| AI investigation | Real Anthropic call, no canned fallback, forced-tool output, redaction, injection fencing | PARTIAL: code OK, evidence pack is Northstar not V2 Appendix A, real-model run never verified | src/ai/* |
| Citation validator | Validates against incident evidence only | PASS (needs V2 pack: commit/file+lines/test/log/deploy) | src/ai/validator.ts |
| Human adjudication | Dual leads or named reviewer, append-only, unique per reviewer | PASS; **7-day escalation + backup reviewer not implemented** | src/domain/adjudication.ts |
| Stripe Checkout | subscription mode, metered price, webhook-gated activation | PASS (code); not exercised in a browser | realGateway.ts:41 |
| Meter events | Outbox + unique identifier; identifier is ledger-derived, not `vested_<agreement>_<day>` | PARTIAL | realGateway.ts:62 |
| Count gate (Stripe == ledger) before charge | `meterEventTotal` exists; no Close gate | FAIL | no close flow |
| **Close and charge** (cancel invoice_now -> finalize -> pay) | **Not implemented.** v1 advances a Stripe **test clock +32d** (forbidden by V2) | **FAIL (P1)** | src/services/billing.ts, app.ts:202 |
| Payment webhook -> "Paid ✓" | invoice.paid handled; not tied to a `final_invoice_id`, $0-invoice guard not verified | PARTIAL | src/services/webhooks.ts |
| Multi-visitor isolation | Seeded personas + shared orgs; `/api/demo/reset` **truncates all tables** (would wipe every judge's state). No "Start demo" per visitor | **FAIL (P1)** | app.ts:210, README |
| Demo clock "Skip 1 day / to 10 / to end" | `advance through day N` exists; V2 buttons absent | PARTIAL | src/services/demo.ts |
| SIMULATED labels / Appendix A pack | v1 fixture labelled DEMO_FIXTURE; EUR floor() evidence pack absent | FAIL | src/fixtures/northstar.ts |
| Public deployment | **None.** Dockerfile/render.yaml only; Express + PGlite on disk is not Vercel-compatible | **FAIL (P1)** | README "not performed" |
| Secrets | `.env` git-ignored; keys read server-side only | PASS (bundle scan not done) | .gitignore |

## Stripe sandbox facts verified (scripts/spike-v2.ts, test mode)
- Meter `vested_earned_cents` exists, SUM. $0.01 metered price creates. (Spike 1 PASS)
- Duplicate meter-event identifier is rejected by Stripe ("An event already exists"). (PASS)
- Meter summaries reflected 30000 units after **~75 s** (Spike 3: slow; V2 fallback threshold is ~2 min -> keep the wait state + finished example).
- `subscriptions.cancel(invoice_now:true)` -> draft invoice total 30000 -> `finalize/pay` -> status `paid`, 30000 collected. (Spike 4 PASS; primary sequence works, fallback not needed.) Note the draft invoice must be finalized then paid by us.
- Not yet verified: Checkout-in-browser with only the metered price (Spike 2), `invoice.paid` webhook arrival at a public URL, failed card 4000…0341 end to end. The spike attached `tok_visa` via API, which is not Checkout.

## Findings
P0: R2 allocation differs from V2 (money amounts per day). Fix: base+remainder-to-first-days, update tests.
P0: `/api/demo/reset` wipes all visitors (cross-visitor data loss) — must be removed for public demo.
P1: No Close-and-charge, no count gate, test clock still used.
P1: No Start-demo-per-visitor, no Viewing-as switch, no V2 Appendix A pack, no V2 demo buttons.
P1: No public deployment (and current stack can't deploy on Vercel as-is).
P2: UNKNOWN-day 7-day reviewer route, backup reviewer, "Fix deployed restarts billing" semantics, meter identifier format.
Test-suite result: see DEMO_READINESS.md.

---
## Fix log (12 Dec, same day)
| Finding | Fix | Verified |
|---|---|---|
| P0 R2 allocation | `allocateDaily` = floor(max/30) + remainder to first days (src/domain/pricing.ts) | tests/pricing.test.ts (100000 -> ten 3334 + twenty 3333; 101 -> eleven 4 + nineteen 3) |
| P0 global reset wipes visitors | `/api/demo/reset` removed | security test: 404 |
| P1 no Close and charge / count gate | src/services/close.ts + `POST /api/agreements/:id/close`, `GET .../close-status`, migration 002 (`final_invoice_id`, `final_payment`). Locked unless: no undecided/unsent days, Stripe count == ledger. Single-claim (no double charge). | tests/close.test.ts (6) + LIVE sandbox: 4242 -> invoice `in_1UluIEK8BcRaZ8rXV779S1BW` paid 270000 |
| P1 test clock | Checkout no longer creates a test clock; stripe-clock route + button removed | tsc/tests |
| P0 webhook: only final invoice marks Paid | `invoice.paid` for $0 setup/other invoices ignored; PAID/FAILED only for the close invoice | tests/close.test.ts |
| P1 per-visitor demo | `POST /api/demo/start` creates own orgs/users/repo/accepted agreement; `/api/demo/:id/view-as` limited to that agreement's people; UI "Start demo" + "Viewing as" | tests/security.test.ts |
| Bug found by live test | Declined card made `pay()` throw -> close rolled back after the sub was already cancelled. Now returns open invoice; `invoice.payment_failed` webhook -> FAILED | live re-run pending |

Suite: 113/113 pass (6 files).

## Still open
- V2 Appendix A evidence pack (EUR floor() bug, 3 decoys, L7 injection) not yet swapped in; AI still investigates the Northstar `>` vs `>=` pack. Real-model run not yet done.
- UNKNOWN-day 7-day reviewer route, backup reviewer, "Fix deployed" action, meter identifier `vested_<agreement>_<day>`.
- No public deployment; no live webhook delivery test (needs a public URL).
- Browser Checkout (Spike 2) not run.

## Fix log, round 2
- V2 Appendix A evidence pack in src/fixtures/northstar.ts (7c41e2a/9f0b311/2a8d6f0, d-870/881/903/917, L1-L9 incl. L7 injection, ci-5521 test). Validator unchanged; tests updated.
- Votes may be cast while the incident is open; they take effect when "Fix deployed" resolves it (src/services/reviews.ts, incidents.ts).
- Demo clock: Skip 1 day / Skip to day 10 (lands 1h into day 10: $800 billed, day 9 in its 24h window) / Skip to end / Fix deployed. Start demo uses 24h report window.
- UNKNOWN days: reviewer vote route + 7-day escalation (src/services/close.ts, migration 003).
- Declined card on close: invoice stays open, no rollback (live-verified).
