-- A code that gives one organization to whoever enters it after signing in.
-- An operator makes it for the owner of a reserved name (`shared/org-codes.js`).
-- Ended means used, cancelled or replaced by a newer code.
CREATE TABLE org_codes (
  code_sha256 TEXT PRIMARY KEY,
  org TEXT NOT NULL,
  issued_by TEXT NOT NULL REFERENCES users(id),
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ended_at INTEGER,
  used_by TEXT REFERENCES users(id)
) STRICT;
CREATE UNIQUE INDEX org_codes_open ON org_codes(org) WHERE ended_at IS NULL;
