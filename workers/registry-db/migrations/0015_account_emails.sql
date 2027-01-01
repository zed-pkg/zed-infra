-- The address that its holder chose as the main one (`shared/account-emails.js`).
-- NULL means the main address of the oldest sign-in.
ALTER TABLE users ADD COLUMN primary_email TEXT;
-- Codes that we mail to an address, to add it to an account. A code works for
-- ten minutes. Rows last a day, which counts how many we sent, and the backup
-- leaves them out.
CREATE TABLE email_codes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  email TEXT NOT NULL,
  code_sha256 TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  -- How often somebody entered a code for it.
  tries INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX email_codes_by_time ON email_codes(sent_at);
