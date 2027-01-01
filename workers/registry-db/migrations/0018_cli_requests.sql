-- A program such as `zed` that asks for a token, until its person decides in
-- the browser (`shared/cli-requests.js`). The token is made only when the
-- program fetches it, so it is never kept here. Rows last ten minutes, and the
-- backup leaves them out.
CREATE TABLE cli_requests (
  -- Of the secret that only the program has.
  device_sha256 TEXT PRIMARY KEY,
  -- What the program shows and the person compares.
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  org TEXT,
  scopes TEXT NOT NULL,
  days INTEGER NOT NULL,
  -- Who allowed it, or NULL.
  user_id TEXT REFERENCES users(id),
  -- A hash of the network address that asked, to count what one has open.
  network_sha256 TEXT NOT NULL,
  refused INTEGER NOT NULL DEFAULT 0 CHECK (refused IN (0, 1)),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX cli_requests_by_expiry ON cli_requests(expires_at);
CREATE INDEX cli_requests_by_network ON cli_requests(network_sha256);
