-- Multi-currency (USD, EUR, GBP). Agreement currency lives in the immutable terms (agreement_versions.terms->>'currency';
-- absent on older terms = USD). Invoices record the currency Stripe billed in, so reconciliation never compares amounts across currencies.
-- Deliberately no CHECK constraint: an invoice in an unexpected currency must still be recorded (and flagged), not make the webhook fail forever.
ALTER TABLE stripe_invoices ADD COLUMN currency text;
