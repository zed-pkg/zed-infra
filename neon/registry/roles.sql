-- What the Workers may do. dpm does not handle roles and grants, so run this
-- after each change to the schema, as the owner of the tables. It can be run
-- again. README.md says how to make the role: one from the Neon Console or from
-- `neon roles create` may write every table, whatever is revoked here.
--
--   psql "$DIRECT_URL" -v ON_ERROR_STOP=1 -v role=registry_app -f neon/registry/roles.sql
--
-- Rows can be read and written, and the schema cannot be changed.
BEGIN;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, :"role";
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, :"role";
GRANT USAGE ON SCHEMA public TO :"role";
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO :"role";
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO :"role";
-- Nobody changes or deletes what was logged, or the names that are kept.
REVOKE UPDATE, DELETE ON audit_log FROM :"role";
REVOKE INSERT, UPDATE, DELETE ON reserved_orgs FROM :"role";
COMMIT;
