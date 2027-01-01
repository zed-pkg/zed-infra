-- What the scan of a version found (`shared/package-scan.js`). It can be made
-- again from the file, so the backup leaves this out.
CREATE TABLE version_scans (
  org TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  -- `SCAN_RULES` at the time. NULL until it has worked once.
  rules INTEGER,
  -- The highest level of all findings.
  level TEXT CHECK (level IN ('none', 'low', 'medium', 'high')),
  -- JSON: [{ rule, path, line }]. Never a secret itself, only where it is.
  findings TEXT,
  -- 0 when a part of the package could not be looked at.
  complete INTEGER CHECK (complete IN (0, 1)),
  scanned_at INTEGER,
  tries INTEGER NOT NULL DEFAULT 0,
  -- Not before this time, after a failure.
  retry_at INTEGER,
  PRIMARY KEY (org, name, version),
  FOREIGN KEY (org, name, version) REFERENCES versions(org, name, version) ON UPDATE CASCADE ON DELETE CASCADE
) STRICT;
