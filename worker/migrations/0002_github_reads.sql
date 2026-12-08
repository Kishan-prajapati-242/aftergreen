-- What reading a saved run from GitHub keeps (contracts/account-api-v0.md,
-- "Reading from GitHub"). Times are Unix milliseconds. Still no GitHub token,
-- no log text and no evidence: a run read keeps the run's and its jobs'
-- metadata as the Worker checked it, and a job log that was received and
-- passed to the browser leaves only a receipt (its size, SHA-256, extent and
-- time). Applied only to local databases.

-- The failed job chosen for an investigation: set by a run read (the job the
-- address names, or the attempt's only failed job) or by the user. NULL when
-- none is chosen. run_job_id stays what the address named.
ALTER TABLE investigations ADD COLUMN selected_job_id INTEGER CHECK (selected_job_id IS NULL OR selected_job_id > 0);

-- The latest run read of an investigation: the snapshot is JSON that the
-- Worker built from checked fields (RunSnapshot in the contract), never
-- GitHub's answer. Its size is bounded in bytes (src/snapshot.ts,
-- SNAPSHOT_BYTES_MAX), under D1's limit on one row.
CREATE TABLE run_reads (
  investigation_id TEXT PRIMARY KEY REFERENCES investigations (id) ON DELETE CASCADE,
  read_at INTEGER NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 999),
  snapshot TEXT NOT NULL CHECK (length(CAST(snapshot AS BLOB)) BETWEEN 2 AND 1000000)
) STRICT;

-- The latest log received for each job of an investigation.
CREATE TABLE log_receipts (
  investigation_id TEXT NOT NULL REFERENCES investigations (id) ON DELETE CASCADE,
  job_id INTEGER NOT NULL CHECK (job_id > 0),
  received_at INTEGER NOT NULL,
  received_bytes INTEGER NOT NULL CHECK (received_bytes >= 0),
  received_sha256 TEXT NOT NULL CHECK (length(received_sha256) = 64),
  extent TEXT NOT NULL CHECK (extent IN ('complete', 'prefix', 'partial')),
  declared_bytes INTEGER CHECK (declared_bytes IS NULL OR declared_bytes >= 0),
  PRIMARY KEY (investigation_id, job_id)
) STRICT;
