-- The authenticator app of an account (`shared/second-factor.js`). Without a
-- row, the next sign-in sets one up.
CREATE TABLE authenticators (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  -- Encrypted with the Worker secret TOTP_KEY, which is not in this database.
  secret TEXT NOT NULL,
  -- What the app shows next to the code, to tell several accounts apart.
  label TEXT NOT NULL,
  -- The 30 seconds of the last code that was used. No code works twice.
  last_step INTEGER NOT NULL,
  -- Codes tried since the last right one, and when the next may be tried.
  tries INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  -- Of the app that is to replace this one, until its first code.
  new_secret TEXT
) STRICT;
-- For somebody without their phone. Each works once, and then its row goes.
CREATE TABLE recovery_codes (
  user_id TEXT NOT NULL REFERENCES users(id),
  code_sha256 TEXT NOT NULL,
  PRIMARY KEY (user_id, code_sha256)
) STRICT;
-- Which account somebody chose after signing in with a provider, and the secret
-- for a new authenticator app, encrypted too. JSON, or NULL before they chose.
ALTER TABLE signups ADD COLUMN choice TEXT;
-- 1 when the person gave a code. Sessions from before this are 0 and have ended.
ALTER TABLE sessions ADD COLUMN second_factor INTEGER NOT NULL DEFAULT 0;
