#!/usr/bin/env bash
# Fixture-only. Always provision fresh databases under a local disposable instance.
set -euo pipefail
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD
cd "$(dirname "$0")"
export LC_ALL=C
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
migrations=(../migrations/*.sql)
dpm-state materialize "$tmp/fresh" "${migrations[@]}"
DPM_STATE_DB="sqlite:$tmp/fresh" dpm-state schema main > "$tmp/schema"
jq -eS . "$tmp/schema" > "$tmp/catalog"
diff -u d1-catalog.json "$tmp/catalog"
# Rehearse the whole historical chain on populated tables as well as an empty DB.
dpm-state materialize "$tmp/upgraded" "${migrations[0]}" seed-d1.sql "${migrations[@]:1}"
DPM_STATE_DB="sqlite:$tmp/upgraded" dpm-state schema main | cmp - "$tmp/schema"
DPM_STATE_DB="sqlite:$tmp/upgraded" dpm-state capture registry.json before fixture "$tmp/start"
dpm-state materialize "$tmp/late" "${migrations[@]}" seed-d1.sql
DPM_STATE_DB="sqlite:$tmp/late" dpm-state capture registry.json after fixture "$tmp/end"
dpm-state compare registry.json "$tmp/start" "$tmp/end" "$tmp/schema" > "$tmp/replay.json"
dpm-state verify registry.json "$tmp/start" "$tmp/end" "$tmp/schema" "$tmp/replay.json"
echo "Verified ${#migrations[@]} D1 files on fresh and populated catalogs."
if [[ ${1:-} == --sqlite-only ]]; then exit 0; fi
# CI provides a loopback PostgreSQL service. Never accept a remote URL here.
port=${PGPORT:-5432}
[[ $port =~ ^[0-9]+$ ]]
base="postgres://postgres@127.0.0.1:$port"
name="zed_rehearsal_${BASHPID}_$RANDOM"
psql "$base/postgres" -X -v ON_ERROR_STOP=1 -c "CREATE DATABASE $name"
trap 'rm -rf "$tmp"; psql "$base/postgres" -X -v ON_ERROR_STOP=1 -c "DROP DATABASE $name"' EXIT
url="$base/$name"
args=(--source desired.sql --target "$url" --shadow "$base/postgres")
dpm diff "${args[@]}" --format json > "$tmp/plan.json"
checksum=$(jq -er 'select(.summary.destructive==0 and .summary.manual==0 and .summary.total>0) | .planChecksum' "$tmp/plan.json")
dpm verify "${args[@]}"
dpm apply "${args[@]}" --require-plan-checksum "$checksum" --yes
psql "$url" -X -v ON_ERROR_STOP=1 -f seed-pg.sql
dpm diff "${args[@]}" --fail-on-diff
export DPM_STATE_DB="$url"
dpm-state schema zed_mirror > "$tmp/pg-schema"
ZED_D1_CUT=fixture ZED_NEON_CUT=fixture ZED_NEON_READ_URL="$url" \
  bash reconcile.sh "$tmp/upgraded" "$tmp/pg-schema" "$tmp/evidence"
if ZED_D1_CUT=one ZED_NEON_CUT=two ZED_NEON_READ_URL="$url" \
  bash reconcile.sh "$tmp/upgraded" "$tmp/pg-schema" "$tmp/stale"; then exit 1; fi
test ! -e "$tmp/stale"
psql "$url" -X -v ON_ERROR_STOP=1 -c "UPDATE zed_mirror.versions SET size=size+1 WHERE version='1.0'"
dpm-state capture registry.json after fixture "$tmp/bad"
if dpm-state compare registry.json "$tmp/start" "$tmp/bad" "$tmp/pg-schema" > "$tmp/drift"; then exit 1; fi
grep -q '"changed_fields":{"size":1}' "$tmp/drift"
echo 'Cross-engine projection and deliberate one-byte drift verified.'
