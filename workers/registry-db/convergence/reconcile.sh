#!/usr/bin/env bash
# Read a restored, immutable D1 SQLite snapshot and a matching Neon replica.
# Keep product SQL, access policy and replication boundaries externally approved.
set +x
set -euo pipefail
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD
umask 077
[[ $# == 3 ]] || { echo 'usage: reconcile.sh restored.db approved-pg-schema.json NEW_EVIDENCE_DIR' >&2; exit 2; }
: "${ZED_D1_CUT:?}" "${ZED_NEON_CUT:?}" "${ZED_NEON_READ_URL:?}"
[[ $ZED_D1_CUT == "$ZED_NEON_CUT" ]] || { echo 'Replica checkpoints differ' >&2; exit 1; }
[[ -s $1 && -s $2 ]]
export -n ZED_NEON_READ_URL
here="$(cd "$(dirname "$0")" && pwd)"
scope="$here/registry.json"
source "$here/evidence.sh"
check_replica
out=$3
mkdir -- "$out"
export LC_ALL=C
dpm-state materialize "$out/expected.db" "$here"/../migrations/*.sql
DPM_STATE_DB="sqlite:$out/expected.db" dpm-state schema main >"$out/expected.json"
jq -eS . "$out/expected.json" >"$out/catalog.json"
diff -u "$here/d1-catalog.json" "$out/catalog.json"
DPM_STATE_DB="sqlite:$1" dpm-state schema main >"$out/restored.json"
diff -u "$out/expected.json" "$out/restored.json"
DPM_STATE_DB="sqlite:$1" dpm-state capture "$scope" before "$ZED_D1_CUT" "$out/d1.db"
DPM_STATE_DB="$ZED_NEON_READ_URL" dpm-state capture "$scope" after "$ZED_NEON_CUT" "$out/pg.db"
args=("$scope" "$out/d1.db" "$out/pg.db" "$2")
verify_evidence "$out" "${args[@]}"
