-- Disposable shadow of explicitly public version metadata. No account or issuer identifiers.
CREATE TABLE zpkg_shadow.versions (
  org text NOT NULL CHECK (length(org) BETWEEN 1 AND 214),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 214),
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 256),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  state text NOT NULL CHECK (state IN ('listed', 'yanked', 'removed')),
  digest text CHECK (digest ~ '^[a-f0-9]{64}$'),
  size_bytes bigint CHECK (size_bytes BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (org, name, version),
  CHECK (CASE WHEN state = 'removed' THEN digest IS NULL AND size_bytes IS NULL
              ELSE digest IS NOT NULL AND size_bytes IS NOT NULL END)
);
REVOKE ALL ON zpkg_shadow.versions FROM PUBLIC;
