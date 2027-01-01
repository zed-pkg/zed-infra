-- Passkeys, with which somebody signs in without another service or a code
-- (`shared/passkeys.js`). The private key never leaves the person's device.
CREATE TABLE passkeys (
  -- As the device gave it, in base64url.
  credential_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  -- SubjectPublicKeyInfo in base64url, and its COSE algorithm.
  public_key TEXT NOT NULL,
  algorithm INTEGER NOT NULL,
  name TEXT NOT NULL,
  -- How often a device says it has signed. Many always say 0.
  counter INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  last_used_at INTEGER
) STRICT;
CREATE INDEX passkeys_by_user ON passkeys(user_id);
-- What a device has to sign next. Each works once and for five minutes, and
-- the backup leaves them out.
CREATE TABLE passkey_challenges (
  challenge_sha256 TEXT PRIMARY KEY,
  -- "sign-in", or what else the signature is for.
  purpose TEXT NOT NULL,
  -- NULL while nobody is signed in.
  user_id TEXT REFERENCES users(id),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX passkey_challenges_by_expiry ON passkey_challenges(expires_at);
