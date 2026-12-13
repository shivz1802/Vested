# Demo readiness — 12 Dec 2026 (updated after fixes)

**Verdict: NOT DEMO READY** (deployment and real-AI run outstanding; everything else in the engine is done and tested)

## Done and verified
- Tests: 116/116 pass (6 files). Includes the full V2 90-second script on FakeStripe: skip to day 10 ($800) -> incident -> 2 votes -> skip -> Fix deployed -> skip to end -> days 10-12 EXCLUDED -> $2,700 -> Close -> PAID only on matching invoice.paid.
- V2 R2 allocation (remainder to first days), no test clock, no global reset, per-visitor Start demo + Viewing-as, Close and charge with count gate, UNKNOWN-day reviewer route with 7-day escalation, V2 Appendix A evidence pack (floor() bug, 3 decoys, L7 injection, 9 logs, 4 deploys), meter identifier `vested_<agreement>_<day>`.
- Live Stripe sandbox (test keys): meter+price; duplicate identifier rejected; meter summary lag ~75 s; cancel invoice_now -> finalize -> pay collected $2,700 (`in_1UluIEK8BcRaZ8rXV779S1BW`); declined card leaves invoice OPEN (`in_1UludQK8BcRaZ8rXMngtRnKp`), close no longer rolls back; metered-only Checkout session creates with $0 due and card collection.
- Local server + real Stripe: Start demo -> agreement; Checkout -> real hosted Checkout URL, fresh Stripe customer, no test clock.

## Not done / not verified
1. **Real-model AI run on Appendix A: NOT done.** `ANTHROPIC_API_KEY` is empty in `.env`; the app correctly returns 503 rather than faking a report. Needs a key + credit.
2. **Public deployment: not done** (deferred to the end as requested). Live `invoice.paid` webhook delivery to a public URL: not done. Real browser Checkout entry of 4242: not done (session creation verified only).
3. Backup reviewer: escalation after 7 days lets a single designated reviewer decide; a separate named backup reviewer is not modelled.
4. Incident-vote deadline (7 days) for coverage votes is not auto-escalated (UNKNOWN days are).
5. Concurrent-visitor load/race test and XSS/bundle secret scan on a deployed build: not done.

## Disclose to judges
Simulated monitoring/repo/CI data (labelled); persona switch is a demo interaction, not authentication; sandbox only, not live-payment ready; AI report advisory only.
