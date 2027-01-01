-- Somebody who signed in with a provider and has no account yet, until they
-- agree to create one. `person` is what the provider said, as JSON, with the
-- email address only as its SHA-256. Rows last ten minutes, and the backup
-- leaves them out.
CREATE TABLE signups (
  token_sha256 TEXT PRIMARY KEY,
  person TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
