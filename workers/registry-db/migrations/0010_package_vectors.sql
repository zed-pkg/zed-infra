-- Which version of a package the search by meaning knows. The vectors are in
-- Vectorize and can be made again, so the backup leaves this out.
CREATE TABLE package_vectors (
  org TEXT NOT NULL,
  name TEXT NOT NULL,
  -- NULL until it has worked once.
  version TEXT,
  model TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  -- Not before this time, after a failure.
  retry_at INTEGER,
  PRIMARY KEY (org, name),
  FOREIGN KEY (org, name) REFERENCES packages(org, name)
) STRICT;
