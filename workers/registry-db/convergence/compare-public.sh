#!/usr/bin/env bash
# Read only a frozen, explicitly public projection and the matched replica.
set -euo pipefail
set +x
umask 077
unset PGHOSTADDR PGSERVICE PGSERVICEFILE PGOPTIONS PGPASSWORD
[[ $# == 3 ]] || { echo 'usage: compare-public.sh public.db approved.json NEW_EVIDENCE_DIR' >&2; exit 2; }
: "${ZED_D1_CUT:?}" "${ZED_NEON_CUT:?}" "${ZED_NEON_READ_URL:?}"
export -n ZED_NEON_READ_URL
[[ $ZED_D1_CUT == "$ZED_NEON_CUT" ]] || { echo 'Mismatched source and replica checkpoints' >&2; exit 1; }
[[ -s $1 && -s $2 ]]
here=$(cd "$(dirname "$0")" && pwd)
source "$here/evidence.sh"
check_replica
out=$3
mkdir -- "$out"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
scope="$here/shadow.json"
dpm-state materialize "$tmp/expected" "$here/../../../database/edge-projection.sql"
DPM_STATE_DB="sqlite:$tmp/expected" dpm-state schema main > "$out/expected.json"
DPM_STATE_DB="sqlite:$1" dpm-state schema main > "$out/actual.json"
cmp "$out/expected.json" "$out/actual.json" || { echo 'Public D1 schema drift' >&2; exit 1; }
zed-shadow snapshot "$1" "$tmp/source"
DPM_STATE_DB="sqlite:$tmp/source" dpm-state capture "$scope" before "$ZED_D1_CUT" "$out/before.db"
DPM_STATE_DB="$ZED_NEON_READ_URL" dpm-state capture "$scope" after "$ZED_NEON_CUT" "$out/after.db"
args=("$scope" "$out/before.db" "$out/after.db" "$2")
verify_evidence "$out" "${args[@]}"
