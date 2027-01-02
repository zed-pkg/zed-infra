-- An org has owners, admins and members (`shared/org-members.js`). SQLite
-- cannot change a CHECK, so the table is made again. Nobody was ever a
-- `publisher`, but if somebody is, that is a member now.
CREATE TABLE org_members_with_roles (
  org TEXT NOT NULL REFERENCES orgs(slug),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  PRIMARY KEY (org, user_id)
) STRICT;
INSERT INTO org_members_with_roles (org, user_id, role)
  SELECT org, user_id, CASE role WHEN 'owner' THEN 'owner' ELSE 'member' END FROM org_members;
DROP TABLE org_members;
ALTER TABLE org_members_with_roles RENAME TO org_members;
CREATE INDEX org_members_by_user ON org_members(user_id);
-- Invitations by email. A row goes a week after it was made, also an answered
-- one, because until then it counts as a message that we sent. The backup
-- leaves them out.
CREATE TABLE org_invites (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL REFERENCES orgs(slug),
  -- `orgs.id` at the time. An org that changes hands gets another.
  org_id TEXT NOT NULL,
  -- Whoever accepts must have this address on their account.
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  invited_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  -- When it was accepted, declined or taken back.
  ended_at INTEGER
) STRICT;
CREATE UNIQUE INDEX org_invites_open ON org_invites(org, email) WHERE ended_at IS NULL;
CREATE INDEX org_invites_by_email ON org_invites(email);
