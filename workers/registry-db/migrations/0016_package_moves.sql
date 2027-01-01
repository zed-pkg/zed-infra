-- Moving a package to another name, in the same org or in another one
-- (`shared/package-moves.js`). Its versions stay under the old name, which then
-- takes no new ones and points to the new name.
ALTER TABLE packages ADD COLUMN moved_to_org TEXT;
ALTER TABLE packages ADD COLUMN moved_to_name TEXT;
-- Rows are never deleted: finished ones are the history.
CREATE TABLE package_moves (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL REFERENCES orgs(slug),
  name TEXT NOT NULL,
  to_org TEXT NOT NULL REFERENCES orgs(slug),
  to_name TEXT NOT NULL,
  -- `orgs.id` of both at the start. An org that changes hands gets another.
  org_id TEXT NOT NULL,
  to_org_id TEXT NOT NULL,
  started_by TEXT NOT NULL REFERENCES users(id),
  started_at INTEGER NOT NULL,
  -- The last moment to approve.
  expires_at INTEGER NOT NULL,
  -- These three are set when an owner of `to_org` approves.
  approved_by TEXT REFERENCES users(id),
  approved_at INTEGER,
  finish_at INTEGER,
  ended_at INTEGER,
  -- `void` is a move that stopped being possible.
  outcome TEXT CHECK (outcome IN ('done', 'cancelled', 'declined', 'stopped', 'expired', 'void')),
  FOREIGN KEY (org, name) REFERENCES packages(org, name)
) STRICT;
CREATE UNIQUE INDEX package_moves_open ON package_moves(org, name) WHERE ended_at IS NULL;
CREATE INDEX package_moves_by_receiver ON package_moves(to_org) WHERE ended_at IS NULL;
CREATE INDEX package_moves_by_starter ON package_moves(started_by, started_at);
