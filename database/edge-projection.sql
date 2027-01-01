-- Prototype for an independent public catalogue binding. Never apply to the account DB.
CREATE TABLE public_version (
  org TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('listed','yanked','removed')),
  digest TEXT, size_bytes INTEGER,
  PRIMARY KEY(org,name,version),
  CHECK (CASE WHEN state='removed' THEN digest IS NULL AND size_bytes IS NULL
    ELSE digest IS NOT NULL AND length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'
      AND size_bytes IS NOT NULL AND size_bytes BETWEEN 0 AND 9007199254740991 END)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER prevent_conflict BEFORE UPDATE ON public_version
WHEN (NEW.revision=OLD.revision AND NEW.state<>OLD.state)
  OR (NEW.state<>'removed' AND
      (OLD.state='removed' OR NEW.digest IS NOT OLD.digest OR NEW.size_bytes IS NOT OLD.size_bytes))
BEGIN
  SELECT RAISE(ABORT,'conflicting version event');
END;

CREATE VIEW listed_versions AS SELECT * FROM public_version WHERE state='listed';
