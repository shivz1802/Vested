-- Named backup reviewer (additive only).
-- Agreements proposed from now on must name a backup for every primary reviewer; older rows keep their behaviour (false).
ALTER TABLE agreements ADD COLUMN requires_backup_reviewer boolean NOT NULL DEFAULT false;

-- One row per primary whose decision moved to their backup after the deadline. Append-only, audited.
CREATE TABLE reviewer_handoffs (
  id text PRIMARY KEY,
  incident_id text NOT NULL REFERENCES incidents(id),
  agreement_id text NOT NULL REFERENCES agreements(id),
  primary_user_id text NOT NULL,
  backup_user_id text NOT NULL,
  deadline timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (incident_id, agreement_id, primary_user_id)
);
CREATE TRIGGER reviewer_handoffs_immutable BEFORE UPDATE OR DELETE ON reviewer_handoffs FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER reviewer_handoffs_no_truncate BEFORE TRUNCATE ON reviewer_handoffs FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
