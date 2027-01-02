-- Pictures that owners upload for their orgs and packages. `data` is base64,
-- so that a backup is text. One that nothing uses any more is deleted.
CREATE TABLE icons (
  sha256 TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('image/png', 'image/jpeg', 'image/webp')),
  data TEXT NOT NULL
) STRICT;
-- `icons.sha256`, or NULL for the picture that we draw.
ALTER TABLE orgs ADD COLUMN icon TEXT;
ALTER TABLE packages ADD COLUMN icon TEXT;
CREATE INDEX orgs_by_icon ON orgs(icon) WHERE icon IS NOT NULL;
CREATE INDEX packages_by_icon ON packages(icon) WHERE icon IS NOT NULL;
-- Where the newest version has its source and its mirrors, such as
-- `github gitlab`. NULL is from before we kept it: then `repo_url` says it.
ALTER TABLE packages ADD COLUMN hosts TEXT;
