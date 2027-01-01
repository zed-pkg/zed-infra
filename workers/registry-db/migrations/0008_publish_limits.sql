-- What counts towards the publishing limits of an account. An upload is counted
-- before its file is stored, so that many at once cannot all get through. Rows
-- older than the longest limit are deleted, and the backup leaves them out.
CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  at INTEGER NOT NULL,
  size INTEGER NOT NULL
) STRICT;
CREATE INDEX uploads_by_user ON uploads(user_id, at);
-- Who published it first. NULL for the operator, and for a package from before
-- this was recorded.
ALTER TABLE packages ADD COLUMN created_by TEXT REFERENCES users(id);
CREATE INDEX packages_by_creator ON packages(created_by, created_at);
