-- The public keys that an org signs its packages with. Only the public half is
-- ever here. A key is never deleted, because old versions are checked with it.
CREATE TABLE org_keys (
  org TEXT NOT NULL REFERENCES orgs(slug) ON UPDATE CASCADE,
  key_id TEXT NOT NULL,
  -- Multibase base58btc of 32 bytes, as `zed key show` prints it.
  public_key TEXT NOT NULL,
  -- active: signs new versions. retired: only checks older ones. revoked: was
  -- stolen, so nothing signed with it counts.
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'retired', 'revoked')),
  -- Rounded up, so a version that came without a signature before it is older.
  enrolled_at INTEGER NOT NULL,
  enrolled_by TEXT NOT NULL REFERENCES users(id),
  ended_at INTEGER,
  PRIMARY KEY (org, key_id),
  UNIQUE (org, public_key)
) STRICT;
