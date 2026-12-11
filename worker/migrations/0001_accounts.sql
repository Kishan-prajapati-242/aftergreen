-- Accounts, sessions, profiles and saved investigation metadata
-- (contracts/ts/account-api-v0.ts). Times are Unix milliseconds. Nothing here
-- holds a GitHub token, a log or any evidence: an investigation is a title
-- and the address of one GitHub Actions run, in parts. This migration has
-- been applied only to local databases; it was last changed before any
-- deployment, so it is edited rather than followed by a second one.

CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  -- GitHub's durable user ID; the login can change, and is refreshed at
  -- each sign-in.
  github_id INTEGER NOT NULL UNIQUE CHECK (github_id > 0),
  github_login TEXT NOT NULL CHECK (length(github_login) BETWEEN 1 AND 39),
  created_at INTEGER NOT NULL,
  last_sign_in_at INTEGER NOT NULL
) STRICT;

CREATE TABLE profiles (
  user_id INTEGER PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  updated_at INTEGER NOT NULL
) STRICT;

-- A session is found by the SHA-256 of its token (hex); the token itself is
-- only in the browser's cookie.
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL CHECK (length(csrf_token) = 43),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
) STRICT;
CREATE INDEX sessions_by_user ON sessions (user_id, created_at);
CREATE INDEX sessions_by_expiry ON sessions (expires_at);

CREATE TABLE investigations (
  id TEXT PRIMARY KEY CHECK (length(id) = 22),
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  run_owner TEXT NOT NULL CHECK (length(run_owner) BETWEEN 1 AND 39),
  run_repo TEXT NOT NULL CHECK (length(run_repo) BETWEEN 1 AND 100),
  run_id INTEGER NOT NULL CHECK (run_id > 0),
  -- NULL when the address named no attempt, or no job.
  run_attempt INTEGER CHECK (run_attempt IS NULL OR run_attempt BETWEEN 1 AND 999),
  run_job_id INTEGER CHECK (run_job_id IS NULL OR run_job_id > 0),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX investigations_by_user ON investigations (user_id, created_at);
