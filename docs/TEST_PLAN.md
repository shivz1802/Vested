# Vested — Test Plan & Results

Run: `npm test` (vitest 3, fresh in-memory PostgreSQL per DB test) and `npm run typecheck` (tsc strict).

**Real PostgreSQL run (13 Dec 2026):** the full suite was also run against a real PostgreSQL 16.16 server in Docker (`TEST_DATABASE_URL=...`): 124/124 pass, and 124/124 on PGlite. That run found two things PGlite alone never showed: (1) `TRUNCATE` bypassed the append-only triggers on the audit log and the other append-only tables (fixed by migration `004_block_truncate.sql`, covered by `tests/db.test.ts`); (2) the outbox worker compared the app's clock with the DB's `now()`, so a row created a few ms earlier could look not-yet-due (about 1 run in 3 of the Stripe suite failed until the worker used the DB clock on the real clock). Not yet run: the new CI workflow on GitHub.
All Stripe interaction in automated tests goes through **FakeStripe** (webhook *signature verification* uses the real Stripe SDK code path with a locally generated signature). AI tests use a **scripted LLM**. Neither proves behaviour of the live services — see "Not covered".

## Results
Last full run (before the final two small edits listed below): **105 tests in 5 files — 104 passed, 1 failed**; the failure was a self-check in `security.test.ts` that matched the word "innerHTML" in a UI comment. After rewording, `security.test.ts` re-ran **14/14 passed**. Per file: `pricing.test.ts` 26, `e2e.test.ts` 25, `stripe.test.ts` 22, `ai.test.ts` 18, `security.test.ts` 14. `tsc --noEmit` clean.
Two edits were made after that full run (an error-handler mapping for an unconfigured Stripe, and the UI comment); a complete re-run was started but its result had not been recorded when this document was written. Re-run `npm test` to confirm: expected 105/105.
Observed bugs found by the tests and fixed during the build: independent reviewers could not open the agreement they were designated on; late-reported incidents on a just-completed agreement were not linked; raw secret-like strings in incident logs were returned by the API (now redacted at ingest + serve); webhook prefetched Stripe state for unpaid sessions.

## Coverage by brief category
| Brief § | Where | Cases |
|---|---|---|
| A Financial correctness | `pricing.test.ts`, `e2e.test.ts` | $3,000/30 days; 27 days = $2,700 (full flow incl. Stripe meter events = 27, total 270000); zero healthy days = 0; exact-sum allocation for 5,000 caps (≤1¢ spread); rejects bad caps; nothing past day 30; no billing before acceptance / before deployment / deployment earlier than acceptance+payment; wrong deployed SHA never activates; concurrent workers; separate ledgers + different rates; amendment cannot change fee/commit and never rewrites versions; ledger/audit append-only; **DB trigger rejects accrual above cap**; duplicate events (outbox/meter unique constraints, stable identifiers) |
| B Time & boundaries | `pricing.test.ts`, `e2e.test.ts` | DST-immune 24h UTC windows; deployment just before/after UTC midnight; month crossing; incident exactly at boundary (half-open); incident within one day; incident spanning 3 days = exactly 3 windows; contract ending with unresolved incident; delayed telemetry (UNKNOWN stays PENDING); late-reported incident reverses unsent accruals; retry after close is a no-op (idempotent re-run) |
| C Incident corner cases | `e2e.test.ts`, `ai.test.ts` | unrelated service / non-qualifying severity does not pause; one incident → two changes, both paused, separately adjudicated; incident cannot close without verified remediation; commit not deployed at incident start rejected as cause; rollback inside window ⇒ not live ⇒ UNKNOWN; monitoring unavailable ⇒ UNKNOWN; unknown attribution never becomes confirmed/healthy |
| D Human review | `pricing.test.ts`, `e2e.test.ts` | unauthorized person; one of two approvals; disagreement ⇒ UNRESOLVED/pending; reviewer removed after signing; named reviewer mode + unavailable reviewer; duplicate approval; other-tenant reviewer; AI cannot bypass quorum (validated 0.99-confidence report leaves ledger/days untouched); adjudication before resolution refused; credit entries for already-sent days |
| E Stripe failures | `stripe.test.ts` | duplicate webhook; out-of-order; redirect without webhook; unpaid/no-payment-method checkout; expired session; webhook handler failure → FAILED → retry succeeds; payment failure (notify both, block new agreements, recovery); subscription cancelled; timeout + backoff; reject; accepted-then-crash; stuck lease recovery; stale preview flagged; adjustment allowed/refused; credit note; paid-event for non-paid invoice ignored; stale `finalized` cannot regress `paid`; unreconciled invoice flagged |
| F AI quality | `ai.test.ts` | hallucinated SHA/path/lines/test/log/deployment; other tenant's SHA; no relevant commit; honest UNKNOWN accepted; invalid JSON; missing confidence; timeout ⇒ FAILED w/o fabrication; high-confidence cap; secret in output redacted; prompt injection fenced + injected output cannot bypass validation; secrets/env/other tenants absent from model input |
| G Security | `security.test.ts` | unauthenticated; forged cookie; cross-tenant agreement/incident/source/diff/investigate/review (404); client vs agency controls; unauthorized approval; amounts recomputed server-side; boundary validation (bad cents, SHA, malicious repo ids incl. `file://`, metadata-IP); bad JSON / wrong content type; webhook bad/missing signature; no Stripe/Anthropic/webhook secrets in any response; XSS (inert JSON + CSP + no HTML-string APIs in UI); path traversal on source endpoint; demo controls 404 when `DEMO_MODE=false`; login rate limit; no upload/URL-fetch surface |

## Release-blocker acceptance checklist (§11)
| | Item | Evidence |
|---|---|---|
| A | Agreement acceptance | ✅ automated |
| B | Real AI investigation runs against repo evidence | ⚠️ pipeline automated with scripted LLM; **real model not run** |
| C | Every cited reference validated | ✅ automated |
| D | Covered defects need authorized human approval | ✅ automated |
| E | $2,700 for the scenario | ✅ automated (ledger and meter events) |
| F | Confirmed defect days excluded | ✅ automated |
| G | Unresolved days remain pending | ✅ automated |
| H | Duplicates cannot double charge | ✅ automated |
| I | Checkout uses the assigned sandbox | ❌ **not verified** (no key) — code path built |
| J | Real sandbox payment verified through webhook | ❌ **not verified** |
| K | Metered usage equals ledger | ✅ against FakeStripe; ❌ live not verified |
| L | Invoice preview available, accurately labelled | ✅ labelling/UI; ❌ live Stripe preview not verified |
| M | Payment failure handled | ✅ against simulated webhooks; ❌ live (card `…0341`) not run |
| N | Publicly deployed | ❌ **not deployed** |
| O | Entire demo without manual DB edits | ✅ at the DB/API level; ⚠️ UI path not browser-tested here |

## Not covered / known gaps
Live Stripe (Checkout, 3DS challenge, saved-card removal, real timeouts), real LLM behaviour, browser/UI automation (no Playwright run), load/rate-abuse beyond the login limiter, penetration testing, multi-process concurrency on a real Postgres connection pool (PGlite serialises transactions, so the concurrency test proves idempotency constraints, not lock contention). Brief items "3DS requirement" and "saved card removed" are therefore **untested** (the recovery flow exists but was only exercised through payment-failed webhooks).

## Reproduce
`npm ci && npm run typecheck && npm test`
