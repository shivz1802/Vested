-- Notification channels per organization, and an outbox so nothing is sent twice (additive only).
CREATE TABLE notification_settings (
  org_id text PRIMARY KEY REFERENCES organizations(id),
  in_app boolean NOT NULL DEFAULT true,
  email boolean NOT NULL DEFAULT false,
  slack boolean NOT NULL DEFAULT false,
  slack_webhook_url text,                 -- write-only through the API; never returned
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per emitted event (dedupe: a duplicate webhook or re-evaluation emits nothing new).
CREATE TABLE notification_events (
  event_key text PRIMARY KEY,
  event text NOT NULL,
  agreement_id text REFERENCES agreements(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notification_outbox (
  id text PRIMARY KEY,
  event_key text NOT NULL REFERENCES notification_events(event_key),
  org_id text NOT NULL REFERENCES organizations(id),
  channel text NOT NULL CHECK (channel IN ('email','slack')),
  target text NOT NULL,                   -- email address, or 'org' for the org's Slack webhook
  subject text NOT NULL,
  body text NOT NULL,                     -- event name + link only: never code, evidence or amounts
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED','CANCELLED')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE (event_key, org_id, channel, target)
);
CREATE INDEX notification_outbox_pending ON notification_outbox(status, next_attempt_at);
