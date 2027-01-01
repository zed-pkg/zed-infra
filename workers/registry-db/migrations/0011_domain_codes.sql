-- Codes that we mail to an address such as admin@acme.com, to let one person
-- show that the domain is theirs (`shared/domain-codes.js`). Rows last a day,
-- which also counts how many we sent, and the backup leaves them out.
CREATE TABLE domain_codes (
  code_sha256 TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  domain TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX domain_codes_expiry ON domain_codes(expires_at);
