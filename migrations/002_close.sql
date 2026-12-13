-- V2: Day 30 closes the agreement; only the final invoice we create may mark it PAID.
ALTER TABLE agreements ADD COLUMN final_invoice_id text;
ALTER TABLE agreements ADD COLUMN final_payment text NOT NULL DEFAULT 'NONE' CHECK (final_payment IN ('NONE','CLOSING','PAID','FAILED'));
ALTER TABLE agreements ADD COLUMN final_amount_cents integer;
