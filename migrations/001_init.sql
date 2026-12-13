-- Vested schema. PostgreSQL. All money is integer USD cents.

CREATE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only (% blocked)', TG_TABLE_NAME, TG_OP;
END $$ LANGUAGE plpgsql;

CREATE TABLE organizations (
  id text PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('agency','client','independent')),
  country text,
  payment_health text NOT NULL DEFAULT 'OK' CHECK (payment_health IN ('OK','REQUIRES_ATTENTION')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id text PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  org_id text NOT NULL REFERENCES organizations(id),
  role text NOT NULL CHECK (role IN ('admin','tech_lead','reviewer')),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, org_id, role)
);

CREATE TABLE repositories (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id),
  name text NOT NULL,
  url text,
  default_branch text NOT NULL DEFAULT 'main',
  UNIQUE (org_id, name)
);

-- Fixture/connected-repo content (commits + files at each commit). Read-only evidence store.
CREATE TABLE repo_commits (
  repo_id text NOT NULL REFERENCES repositories(id),
  sha text NOT NULL,
  parent_sha text,
  message text NOT NULL,
  author text NOT NULL,
  committed_at timestamptz NOT NULL,
  diff text NOT NULL,
  PRIMARY KEY (repo_id, sha)
);
CREATE TABLE repo_files (
  repo_id text NOT NULL,
  sha text NOT NULL,
  path text NOT NULL,
  content text NOT NULL,
  PRIMARY KEY (repo_id, sha, path),
  FOREIGN KEY (repo_id, sha) REFERENCES repo_commits(repo_id, sha)
);

CREATE TABLE code_changes (
  id text PRIMARY KEY,
  repo_id text NOT NULL REFERENCES repositories(id),
  pr_ref text NOT NULL,
  title text NOT NULL,
  target_branch text NOT NULL,
  accepted_commit_sha text NOT NULL,
  UNIQUE (repo_id, pr_ref),
  FOREIGN KEY (repo_id, accepted_commit_sha) REFERENCES repo_commits(repo_id, sha)
);

CREATE TABLE agreements (
  id text PRIMARY KEY,
  agency_org_id text NOT NULL REFERENCES organizations(id),
  client_org_id text NOT NULL REFERENCES organizations(id),
  repo_id text NOT NULL REFERENCES repositories(id),
  change_id text NOT NULL REFERENCES code_changes(id),
  current_version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED','ACCEPTED','ACTIVE','COMPLETED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'NONE' CHECK (payment_status IN ('NONE','CHECKOUT_PENDING','AUTHORIZED','REQUIRES_ATTENTION','CANCELLED')),
  activated_at timestamptz,
  payment_authorized_at timestamptz,
  sim_now timestamptz,           -- DEMO MODE only: simulated product clock. NULL = real time.
  created_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (agency_org_id <> client_org_id)
);
CREATE INDEX agreements_agency_idx ON agreements(agency_org_id);
CREATE INDEX agreements_client_idx ON agreements(client_org_id);

-- Immutable contract terms per version.
CREATE TABLE agreement_versions (
  id text PRIMARY KEY,
  agreement_id text NOT NULL REFERENCES agreements(id),
  version integer NOT NULL,
  terms jsonb NOT NULL,
  terms_hash text NOT NULL,
  created_by text NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agreement_id, version)
);
CREATE TRIGGER agreement_versions_immutable BEFORE UPDATE OR DELETE ON agreement_versions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE agreement_acceptances (
  id text PRIMARY KEY,
  agreement_id text NOT NULL REFERENCES agreements(id),
  version integer NOT NULL,
  party text NOT NULL CHECK (party IN ('agency','client')),
  user_id text NOT NULL REFERENCES users(id),
  terms_hash text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agreement_id, version, party),
  FOREIGN KEY (agreement_id, version) REFERENCES agreement_versions(agreement_id, version)
);
CREATE TRIGGER agreement_acceptances_immutable BEFORE UPDATE OR DELETE ON agreement_acceptances FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE deployments (
  id text PRIMARY KEY,
  repo_id text NOT NULL REFERENCES repositories(id),
  change_id text REFERENCES code_changes(id),   -- NULL = unrelated deployment
  environment text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('initial','remediation','rollback','unrelated')),
  commit_sha text NOT NULL,
  deployed_at timestamptz NOT NULL,
  external_ref text NOT NULL,
  UNIQUE (repo_id, external_ref)
);
CREATE INDEX deployments_repo_time_idx ON deployments(repo_id, deployed_at);

CREATE TABLE health_observations (
  id text PRIMARY KEY,
  repo_id text NOT NULL REFERENCES repositories(id),
  service text NOT NULL,
  observed_at timestamptz NOT NULL,
  telemetry_available boolean NOT NULL,
  error_rate numeric,
  p95_ms integer,
  checks_passed boolean,
  evidence_valid boolean NOT NULL DEFAULT true,
  source text NOT NULL,
  UNIQUE (repo_id, service, observed_at)
);

CREATE TABLE contract_days (
  id text PRIMARY KEY,
  agreement_id text NOT NULL REFERENCES agreements(id),
  day_index integer NOT NULL CHECK (day_index BETWEEN 1 AND 30),
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','PROVISIONALLY_HEALTHY','BILLABLE','INCIDENT_PAUSED','UNDER_REVIEW','EXCLUDED_CONFIRMED_DEFECT','BILLABLE_AFTER_REVIEW','METER_SUBMITTED','INVOICED','PAID','CREDITED')),
  state_reason text,
  health text CHECK (health IN ('HEALTHY','UNHEALTHY','UNKNOWN')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agreement_id, day_index),
  CHECK (window_end = window_start + interval '24 hours')
);

CREATE TABLE incidents (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id),  -- owning (agency) tenant
  repo_id text NOT NULL REFERENCES repositories(id),
  ref text NOT NULL,
  title text NOT NULL,
  service text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('SEV1','SEV2','SEV3','SEV4')),
  detected_at timestamptz NOT NULL,
  started_at timestamptz NOT NULL,
  resolved_at timestamptz,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','RESOLVED')),
  remediation_deployment_id text REFERENCES deployments(id),
  remediation_verified boolean NOT NULL DEFAULT false,
  reopens_incident_id text REFERENCES incidents(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, ref)
);

-- Which agreements an incident pauses (only these), plus per-agreement adjudication state.
CREATE TABLE incident_agreements (
  incident_id text NOT NULL REFERENCES incidents(id),
  agreement_id text NOT NULL REFERENCES agreements(id),
  review_status text NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (review_status IN ('PENDING_REVIEW','CONFIRMED_COVERED_DEFECT','NOT_COVERED','UNRESOLVED')),
  resolved_at timestamptz,
  PRIMARY KEY (incident_id, agreement_id)
);

CREATE TABLE incident_evidence (
  id text PRIMARY KEY,
  incident_id text NOT NULL REFERENCES incidents(id),
  kind text NOT NULL CHECK (kind IN ('commit','test','log','deployment','metric')),
  ref_key text NOT NULL,
  payload jsonb NOT NULL,
  content_hash text NOT NULL,
  UNIQUE (incident_id, kind, ref_key)
);
CREATE TRIGGER incident_evidence_immutable BEFORE UPDATE OR DELETE ON incident_evidence FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE ai_investigations (
  id text PRIMARY KEY,
  incident_id text NOT NULL REFERENCES incidents(id),
  status text NOT NULL CHECK (status IN ('VALIDATED','REJECTED_INVALID_EVIDENCE','FAILED')),
  model text NOT NULL,
  prompt_hash text,
  report jsonb,
  validation jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE review_decisions (
  id text PRIMARY KEY,
  incident_id text NOT NULL,
  agreement_id text NOT NULL,
  reviewer_user_id text NOT NULL REFERENCES users(id),
  outcome text NOT NULL CHECK (outcome IN ('CONFIRMED_COVERED_DEFECT','NOT_COVERED','UNRESOLVED')),
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (incident_id, agreement_id, reviewer_user_id),
  FOREIGN KEY (incident_id, agreement_id) REFERENCES incident_agreements(incident_id, agreement_id)
);
CREATE TRIGGER review_decisions_immutable BEFORE UPDATE OR DELETE ON review_decisions FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Append-only financial ledger (source of truth for contractual accruals).
CREATE TABLE billing_ledger (
  id text PRIMARY KEY,
  agreement_id text NOT NULL REFERENCES agreements(id),
  contract_day_id text NOT NULL REFERENCES contract_days(id),
  entry_type text NOT NULL CHECK (entry_type IN ('ACCRUAL','REVERSAL','CREDIT')),
  generation integer NOT NULL DEFAULT 1,                     -- a day can be re-accrued after a reversal (pause then release)
  amount_cents integer NOT NULL CHECK (amount_cents > 0),   -- magnitude; entry_type gives the sign
  idempotency_key text NOT NULL UNIQUE,
  earned_for_day timestamptz NOT NULL,                       -- original earning date (preserved on late adjudication)
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX billing_ledger_one_accrual_per_gen ON billing_ledger(contract_day_id, generation) WHERE entry_type = 'ACCRUAL';
CREATE UNIQUE INDEX billing_ledger_one_reversal_per_gen ON billing_ledger(contract_day_id, generation) WHERE entry_type IN ('REVERSAL','CREDIT');
CREATE TRIGGER billing_ledger_immutable BEFORE UPDATE OR DELETE ON billing_ledger FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Defense in depth: cumulative accruals can never exceed the contractual maximum.
CREATE FUNCTION enforce_cap() RETURNS trigger AS $$
DECLARE cap integer; total integer;
BEGIN
  IF NEW.entry_type <> 'ACCRUAL' THEN RETURN NEW; END IF;
  SELECT (v.terms->>'max_fee_cents')::integer INTO cap FROM agreements a
    JOIN agreement_versions v ON v.agreement_id = a.id AND v.version = a.current_version WHERE a.id = NEW.agreement_id;
  SELECT COALESCE(SUM(CASE WHEN entry_type = 'ACCRUAL' THEN amount_cents ELSE -amount_cents END),0) INTO total FROM billing_ledger WHERE agreement_id = NEW.agreement_id;
  IF total + NEW.amount_cents > cap THEN RAISE EXCEPTION 'accrual exceeds contractual maximum (% + % > %)', total, NEW.amount_cents, cap; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER billing_ledger_cap BEFORE INSERT ON billing_ledger FOR EACH ROW EXECUTE FUNCTION enforce_cap();

CREATE TABLE stripe_customers (
  id text PRIMARY KEY,                       -- Stripe customer id (cus_...)
  agreement_id text NOT NULL UNIQUE REFERENCES agreements(id),
  client_org_id text NOT NULL REFERENCES organizations(id),
  test_clock_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stripe_subscriptions (
  id text PRIMARY KEY,
  agreement_id text NOT NULL UNIQUE REFERENCES agreements(id),
  customer_id text NOT NULL REFERENCES stripe_customers(id),
  status text NOT NULL,
  default_payment_method text,
  current_period_start timestamptz,
  current_period_end timestamptz,
  last_event_created bigint NOT NULL DEFAULT 0,
  checkout_session_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE checkout_sessions (
  id text PRIMARY KEY,
  agreement_id text NOT NULL REFERENCES agreements(id),
  version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('subscription','setup')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','COMPLETED','EXPIRED')),
  url text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE transactional_outbox (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('METER_EVENT','METER_ADJUSTMENT','CREDIT_NOTE')),
  ledger_id text NOT NULL UNIQUE REFERENCES billing_ledger(id),   -- exactly one outbox item per ledger entry
  agreement_id text NOT NULL REFERENCES agreements(id),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENDING','SENT','REJECTED','BLOCKED','CANCELLED')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_due_idx ON transactional_outbox(status, next_attempt_at);

CREATE TABLE stripe_meter_events (
  id text PRIMARY KEY,
  identifier text NOT NULL UNIQUE,               -- permanent dedup, independent of Stripe's rolling window
  outbox_id text NOT NULL UNIQUE REFERENCES transactional_outbox(id),
  ledger_id text NOT NULL UNIQUE REFERENCES billing_ledger(id),
  agreement_id text NOT NULL REFERENCES agreements(id),
  stripe_customer_id text NOT NULL,
  value_cents integer NOT NULL CHECK (value_cents > 0),
  stripe_timestamp timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('SUBMITTED','REJECTED','ADJUSTED')),
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stripe_invoices (
  id text PRIMARY KEY,                           -- in_...
  agreement_id text REFERENCES agreements(id),
  customer_id text NOT NULL,
  subscription_id text,
  status text NOT NULL,
  amount_due integer,
  amount_paid integer,
  period_start timestamptz,
  period_end timestamptz,
  ledger_total_cents integer,                    -- Vested's ledger total for usage included
  reconciled boolean,
  last_event_created bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stripe_webhook_events (
  event_id text PRIMARY KEY,
  type text NOT NULL,
  stripe_created bigint NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','PROCESSED','FAILED')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);

CREATE TABLE notifications (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES organizations(id),
  agreement_id text REFERENCES agreements(id),
  kind text NOT NULL,
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app_settings (key text PRIMARY KEY, value text NOT NULL);

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  agreement_id text,
  details jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_agreement_idx ON audit_log(agreement_id, id);
CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
