CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY, digest TEXT NOT NULL, applied_at INTEGER NOT NULL
) STRICT;
CREATE TABLE deployment (
  single INTEGER PRIMARY KEY CHECK(single = 1), identity TEXT NOT NULL
) STRICT;

-- This journal is the authority for signed identities and service budgets.
-- Decimal TEXT stays canonical. Only application BigInt code sums token values.
CREATE TABLE jobs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('grant','attempt')),
  owner TEXT NOT NULL, reserved TEXT NOT NULL, charge TEXT NOT NULL,
  stage TEXT NOT NULL CHECK(stage IN ('created','prepared','submitted','unknown','confirmed','finalized','failed')),
  progress TEXT NOT NULL CHECK(json_valid(progress) AND json_extract(progress,'$.stage')=stage),
  signature TEXT UNIQUE, signed_bytes BLOB,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_send_at INTEGER,
  CHECK((signature IS NULL)=(signed_bytes IS NULL)),
  CHECK(stage IN ('created','failed') OR signature IS NOT NULL)
) STRICT;
CREATE INDEX work_due ON jobs(stage,updated_at);
-- An append-only audit of every signature, including a never-broadcast grant
-- whose blockhash expired during a long outage. Reuse the grant reservation.
CREATE TABLE signed_identities (
  signature TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id),
  bytes BLOB NOT NULL, blockhash TEXT NOT NULL, last_valid_height TEXT NOT NULL,
  reserved TEXT NOT NULL, signed_at INTEGER NOT NULL
) STRICT;
CREATE INDEX by_identity_job ON signed_identities(job_id);
CREATE TRIGGER signed_no_update BEFORE UPDATE ON signed_identities BEGIN
  SELECT RAISE(ABORT, 'signed identities are immutable');
END;
CREATE TRIGGER signed_no_delete BEFORE DELETE ON signed_identities BEGIN
  SELECT RAISE(ABORT, 'signed identities are immutable');
END;
CREATE TABLE unsent_expirations (
  signature TEXT PRIMARY KEY REFERENCES signed_identities(signature),
  finalized_height TEXT NOT NULL, observed_at INTEGER NOT NULL
) STRICT;

CREATE TABLE grants (
  id TEXT PRIMARY KEY REFERENCES jobs(id), registry_hash TEXT NOT NULL,
  user_hash TEXT NOT NULL, owner TEXT NOT NULL, source_a TEXT NOT NULL,
  source_b TEXT NOT NULL, source_c TEXT NOT NULL, lamports TEXT NOT NULL,
  UNIQUE(registry_hash,user_hash), UNIQUE(registry_hash,owner)
) STRICT;

CREATE TABLE attempts (
  id TEXT PRIMARY KEY REFERENCES jobs(id), mandate TEXT NOT NULL,
  sequence TEXT NOT NULL, intent TEXT NOT NULL CHECK(json_valid(intent)),
  receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
  live INTEGER NOT NULL CHECK(live IN (0,1)), accepted INTEGER NOT NULL CHECK(accepted IN (0,1))
) STRICT;
CREATE UNIQUE INDEX one_outstanding_attempt ON attempts(mandate) WHERE live=1;
CREATE UNIQUE INDEX never_repeat_accepted_sequence ON attempts(mandate,sequence) WHERE accepted=1;
CREATE INDEX by_mandate ON attempts(mandate,sequence);

CREATE TABLE reference_observations (
  id TEXT PRIMARY KEY, observation TEXT NOT NULL CHECK(json_valid(observation)),
  observed_at INTEGER NOT NULL
) STRICT;
CREATE TABLE snapshots (
  id TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload)), observed_at INTEGER NOT NULL
) STRICT;
CREATE TABLE checkpoints (
  name TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value)), updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE diagnostics (
  id INTEGER PRIMARY KEY, observed_at INTEGER NOT NULL, category TEXT NOT NULL, detail TEXT NOT NULL
) STRICT;
CREATE INDEX diagnostics_age ON diagnostics(observed_at);
PRAGMA user_version = 1;
