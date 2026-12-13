-- GitHub deploy signal (additive only).
ALTER TABLE repositories ADD COLUMN github_full_name text;          -- owner/name; NULL = fixture repository (demo spaces)
CREATE UNIQUE INDEX repositories_github_full_name ON repositories(github_full_name) WHERE github_full_name IS NOT NULL;
ALTER TABLE deployments ADD COLUMN source text NOT NULL DEFAULT 'fixture';  -- 'fixture' | 'github'

-- Every verified GitHub delivery, keyed by X-GitHub-Delivery (idempotency, like stripe_webhook_events).
CREATE TABLE github_webhook_events (
  delivery_id text PRIMARY KEY,
  event text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','PROCESSED','IGNORED','FAILED')),
  note text,
  attempts integer NOT NULL DEFAULT 0,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

-- Inbound integration work (webhook and daily reconciliation both enqueue here; one row per GitHub deployment).
CREATE TABLE integration_outbox (
  id text PRIMARY KEY,
  kind text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DONE','IGNORED','FAILED')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX integration_outbox_pending ON integration_outbox(status, next_attempt_at);
