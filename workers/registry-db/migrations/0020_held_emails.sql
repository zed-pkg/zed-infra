-- Addresses that a service of an account has verified, but that nobody has
-- approved for this account yet (`shared/account-emails.js`). Until then the
-- address neither finds the account nor counts for it.
CREATE TABLE held_emails (
  user_id TEXT NOT NULL REFERENCES users(id),
  email TEXT NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (user_id, email)
) STRICT;
