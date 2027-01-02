-- Questions and comments on a release (`shared/release-comments.js`).
CREATE TABLE release_comments (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  -- For links and forms.
  id TEXT NOT NULL UNIQUE,
  org TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  -- What it answers, or NULL. `depth` is 0 for a comment, 1 for a reply and 2
  -- for a reply to a reply, which takes no more.
  parent INTEGER REFERENCES release_comments(seq),
  depth INTEGER NOT NULL CHECK (depth BETWEEN 0 AND 2),
  user_id TEXT NOT NULL REFERENCES users(id),
  -- The author chose to show that they belong to the org.
  as_member INTEGER NOT NULL CHECK (as_member IN (0, 1)),
  -- Plain text. Empty once it is removed.
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  removed_at INTEGER,
  removed_by TEXT REFERENCES users(id),
  CHECK ((parent IS NULL) = (depth = 0)),
  FOREIGN KEY (org, name, version) REFERENCES versions(org, name, version)
) STRICT;
CREATE INDEX release_comments_by_release ON release_comments(org, name, version, seq);
CREATE INDEX release_comments_by_user ON release_comments(user_id, created_at);
