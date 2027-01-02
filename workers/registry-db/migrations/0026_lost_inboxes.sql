-- People who can no longer read the inbox of their primary address, and wait
-- until another one takes its place (`shared/lost-inbox.js`).
CREATE TABLE lost_inboxes (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  old_email TEXT NOT NULL,
  new_email TEXT NOT NULL,
  ready_at INTEGER NOT NULL,
  -- When the authenticator app was connected. Another app ends the wait.
  app_added_at INTEGER NOT NULL,
  -- Of the secret in the link that we mailed to the old address.
  stop_sha256 TEXT NOT NULL UNIQUE
) STRICT;
