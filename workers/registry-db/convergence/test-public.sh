#!/usr/bin/env bash
# Run only on a disposable loopback PostgreSQL cluster.
set -euo pipefail
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD
umask 077
cd "$(dirname "$0")"
root=../../..
files=("$root"/neon/registry-shadow/migrations/*.sql)
[[ ${#files[@]} == 1 ]] || { echo 'Update the reviewed shadow ledger' >&2; exit 1; }
migration="$root/neon/registry-shadow/migrations/0001_version_catalogue.sql"
hash=30ae9cc246ce5a0616cd39b63e5caad1c2ad7fd7d26383637d0ca9acadbacdd0
[[ $(sha256sum "$migration" | cut -d' ' -f1) == "$hash" ]]
port=${PGPORT:-5432}
[[ $port =~ ^[0-9]+$ ]]
base="postgres://postgres@127.0.0.1:$port"
name="zed_shadow_test_${BASHPID}$RANDOM"
marker="$RANDOM$RANDOM$RANDOM"
url="$base/$name"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
psql "$base/postgres" -X -v ON_ERROR_STOP=1 -c "CREATE DATABASE $name"
trap 'rm -rf "$tmp"; psql "$base/postgres" -X -v ON_ERROR_STOP=1 -c "DROP DATABASE $name"' EXIT
sql() { psql "$url" -X -v ON_ERROR_STOP=1 -Atq "$@"; }
fail_if_ok() { if "$@"; then echo 'Expected rejection' >&2; exit 1; fi; }
sql -c "CREATE SCHEMA zpkg_shadow; REVOKE ALL ON SCHEMA zpkg_shadow FROM PUBLIC;
  CREATE TABLE zpkg_shadow.migrations(name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp());
  INSERT INTO zpkg_shadow.migrations VALUES ('0001_version_catalogue.sql','$hash');
  CREATE TABLE public.zed_local_rehearsal(marker text NOT NULL);
  INSERT INTO public.zed_local_rehearsal VALUES ('$marker');"
sql -f "$migration"
DPM_STATE_DB="$url" dpm-state schema zpkg_shadow > "$tmp/approved"
cat > "$tmp/seed.sql" <<'SQL'
WITH RECURSIVE seq(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM seq WHERE x<205)
INSERT INTO public_version
SELECT 'demo','pkg',printf('v%03d',x),9007199254740991,
  CASE WHEN x=201 THEN 'removed' WHEN x%2=0 THEN 'yanked' ELSE 'listed' END,
  CASE WHEN x<>201 THEN printf('%064x',x) END,
  CASE WHEN x<>201 THEN 9007199254740991-x END FROM seq ORDER BY x DESC;
SQL
edge="$root/database/edge-projection.sql"
export WRANGLER_SEND_METRICS=false
cat > "$tmp/wrangler.toml" <<'TOML'
name = "public-shadow-test"
compatibility_date = "2026-08-28"
[[d1_databases]]
binding = "EDGE"
database_name = "public-shadow-test"
database_id = "00000000-0000-0000-0000-000000000000"
TOML
for input in "$edge" "$tmp/seed.sql"; do
  ../../node_modules/.bin/wrangler d1 execute EDGE --local --persist-to "$tmp/store" \
    --config "$tmp/wrangler.toml" --file "$input"
done
mapfile -t paths < <(find "$tmp/store/v3/d1" -type f -name '*.sqlite' ! -name metadata.sqlite)
[[ ${#paths[@]} == 1 && -s ${paths[0]} ]]
source_db=${paths[0]}
zed-shadow snapshot "$source_db" "$tmp/staged"
load=(zed-shadow backfill-local "$tmp/staged" "$port" "$name")
fail_if_ok "${load[@]}" wrong-marker
# Inject failure in the second batch and prove rollback, restart and replay.
sql -c "ALTER TABLE zpkg_shadow.versions ADD CONSTRAINT fault CHECK(version <> 'v155')"
fail_if_ok "${load[@]}" "$marker"
[[ $(sql -c 'SELECT count(*) FROM zpkg_shadow.versions') == 100 ]]
sql -c 'ALTER TABLE zpkg_shadow.versions DROP CONSTRAINT fault'
[[ $("${load[@]}" "$marker") == 'checked=205 inserted=105' ]]
[[ $("${load[@]}" "$marker") == 'checked=205 inserted=0' ]]
export ZED_NEON_READ_URL="$url" ZED_NEON_CUT=fixture ZED_D1_CUT=fixture
check() { bash compare-public.sh "$source_db" "$tmp/approved" "$tmp/$1"; }
check clean
[[ -s "$tmp/clean/receipt.json" ]]
fail_if_ok bash compare-public.sh "$source_db" "$tmp/approved" "$tmp/clean"
dpm-state materialize "$tmp/empty" "$edge"
fail_if_ok bash compare-public.sh "$tmp/empty" "$tmp/approved" "$tmp/no-rows"
[[ ! -e "$tmp/no-rows/receipt.json" ]]
dpm-state materialize "$tmp/registry" ../migrations/*.sql seed-d1.sql
fail_if_ok bash compare-public.sh "$tmp/registry" "$tmp/approved" "$tmp/wrong-source"
[[ ! -e "$tmp/wrong-source/before.db" ]]
ZED_D1_CUT=stale fail_if_ok check stale
[[ ! -e "$tmp/stale" ]]
sql -c "UPDATE zpkg_shadow.versions SET revision=revision-1 WHERE version='v102'"
fail_if_ok "${load[@]}" "$marker"
fail_if_ok check changed
[[ ! -e "$tmp/changed/receipt.json" ]]
jq -e '.tables.versions[2].changed_fields.revision == 1' "$tmp/changed/comparison.json" >/dev/null
sql -c "UPDATE zpkg_shadow.versions SET revision=revision+1 WHERE version='v102';
        UPDATE zpkg_shadow.migrations SET sha256=repeat('0',64)"
fail_if_ok check ledger
jq -e '.tables.migrations[2].changed_fields.sha256 == 1' "$tmp/ledger/comparison.json" >/dev/null
sql -c "UPDATE zpkg_shadow.migrations SET sha256='$hash';
        DELETE FROM zpkg_shadow.versions WHERE version='v201'"
fail_if_ok check lost
jq -e '.tables.versions[2].deleted == 1' "$tmp/lost/comparison.json" >/dev/null
echo 'Verified public projection, rollback, resume, replay, ledger, drift and tombstones.'
