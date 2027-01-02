-- PostgreSQL read replica projection. No session, token secret or identity tables.
CREATE SCHEMA zed_mirror;
CREATE TABLE zed_mirror.packages (
  org text NOT NULL, name text NOT NULL, collision_key text NOT NULL,
  description text, repo_url text, created_at bigint NOT NULL,
  updated_at bigint NOT NULL, created_by text, moved_to_org text, moved_to_name text,
  icon text, hosts text,
  PRIMARY KEY (org, name), UNIQUE (org, collision_key)
);
CREATE TABLE zed_mirror.versions (
  org text NOT NULL, name text NOT NULL, version text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size bigint NOT NULL CHECK (size >= 0), org_id text,
  repo_check text NOT NULL CHECK (repo_check IN ('proven','unchecked_host','none','operator')),
  repo_id bigint, published_by text, token_id text, received_at bigint NOT NULL,
  yanked boolean NOT NULL DEFAULT false, removed_at bigint,
  PRIMARY KEY (org, name, version),
  FOREIGN KEY (org, name) REFERENCES zed_mirror.packages(org, name)
);
