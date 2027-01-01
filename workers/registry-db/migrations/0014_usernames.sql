-- The name that a person picks for an account (`shared/usernames.js`). It is
-- NULL for an account from before this, until they pick one. Then `login`, the
-- name at the service, is shown.
ALTER TABLE users ADD COLUMN username TEXT;
-- When they last changed it. NULL after the first choice.
ALTER TABLE users ADD COLUMN username_changed_at INTEGER;
-- Every username that an account has or had. A row is never deleted, so nobody
-- can take an old name and pass for the one who had it.
CREATE TABLE usernames (
  -- Without `-`, so `ab-c` and `a-bc` cannot both exist.
  collision_key TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  since INTEGER NOT NULL
) STRICT;
CREATE INDEX usernames_by_user ON usernames(user_id);
