-- One account for all sign-ins with the same email address. Only an address
-- that the provider has verified is kept, and only its SHA-256.
ALTER TABLE identities ADD COLUMN email_sha256 TEXT;
-- NULL for an identity from before this was recorded.
ALTER TABLE identities ADD COLUMN added_at INTEGER;
CREATE INDEX identities_by_email ON identities(email_sha256);
