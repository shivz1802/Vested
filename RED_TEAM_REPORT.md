# Red team (what was actually executed vs. only read)

Executed live (Stripe sandbox): duplicate meter identifier rejected; async summary lag measured (~75 s); cancel invoice_now -> finalize -> pay collects the exact metered total.
Executed in repo tests (FakeStripe, not live Stripe): webhook signature + idempotency + out-of-order, outbox crash recovery, duplicate identifier DB guard, validator rejects foreign/invented evidence, injection fencing, tenant isolation, single-reviewer quorum not enough, removed-reviewer signature ignored.
NOT executed: real-model AI run on V2 Appendix A (pack not present), hallucinated-citation/invalid-JSON/timeout paths against the live model, browser Checkout, live webhook delivery, failed-card path, concurrent visitors, XSS/bundle secret scan on a deployed build, vote-after-7-days.
Known weaknesses: reset endpoint truncates everything; "viewing as" is cookie persona login, not authentication (disclose).
