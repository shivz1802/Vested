-- Row-level triggers (UPDATE/DELETE) do not fire for TRUNCATE, which would let anyone with table access wipe an "append-only" table.
-- Found by running the suite against a real PostgreSQL 16 server. Statement-level BEFORE TRUNCATE triggers close the gap.
-- (TRUNCATE ... CASCADE from a parent table is blocked too, because the trigger fires on the child.)

CREATE TRIGGER agreement_versions_no_truncate BEFORE TRUNCATE ON agreement_versions FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER agreement_acceptances_no_truncate BEFORE TRUNCATE ON agreement_acceptances FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER incident_evidence_no_truncate BEFORE TRUNCATE ON incident_evidence FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER review_decisions_no_truncate BEFORE TRUNCATE ON review_decisions FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER billing_ledger_no_truncate BEFORE TRUNCATE ON billing_ledger FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
