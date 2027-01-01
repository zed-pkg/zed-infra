-- One sign-in may open several accounts, so `user_id` joins the key.
CREATE TABLE identities_new (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  login TEXT NOT NULL,
  -- From before addresses were kept in `identity_emails`. The next sign-in
  -- replaces it.
  email_sha256 TEXT,
  added_at INTEGER,
  PRIMARY KEY (provider, subject, user_id)
) STRICT;
INSERT INTO identities_new SELECT provider, subject, user_id, login, email_sha256, added_at FROM identities ORDER BY rowid;
DROP TABLE identities;
ALTER TABLE identities_new RENAME TO identities;
CREATE INDEX identities_by_email ON identities(email_sha256);
CREATE INDEX identities_by_user ON identities(user_id);
-- The addresses that a provider has verified for a sign-in, in lower case.
CREATE TABLE identity_emails (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT NOT NULL,
  -- 1 for the one that the provider calls the main address.
  is_main INTEGER NOT NULL,
  PRIMARY KEY (provider, subject, email)
) STRICT;
CREATE INDEX identity_emails_by_email ON identity_emails(email);
-- Which of an account's generated pictures it shows. 0 is the automatic one.
ALTER TABLE users ADD COLUMN avatar INTEGER NOT NULL DEFAULT 0;
