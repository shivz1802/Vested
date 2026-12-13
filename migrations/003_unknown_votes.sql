-- V2: UNKNOWN (missing/contradictory health data) days are decided by the designated reviewers. Append-only.
CREATE TABLE unknown_day_votes (
  id text PRIMARY KEY,
  agreement_id text NOT NULL REFERENCES agreements(id),
  day_index integer NOT NULL CHECK (day_index BETWEEN 1 AND 30),
  voter_user_id text NOT NULL REFERENCES users(id),
  healthy boolean NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agreement_id, day_index, voter_user_id)
);
