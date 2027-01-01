#!/usr/bin/env bash
# Prove the pinned Wrangler parser and the Rust replay produce the same state.
set -euo pipefail
umask 077
export LC_ALL=C WRANGLER_SEND_METRICS=false
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
w=node_modules/.bin/wrangler
args=(zpkg-registry --local --persist-to "$tmp/run" --config registry-proxy/wrangler.toml)
"$w" d1 migrations apply "${args[@]}" </dev/null
"$w" d1 execute "${args[@]}" --file registry-db/convergence/seed-d1.sql
mapfile -t databases < <(find "$tmp/run/v3/d1" -type f -name '*.sqlite' ! -name metadata.sqlite)
[[ ${#databases[@]} == 1 && -s ${databases[0]} ]]
dpm-state materialize "$tmp/reference" registry-db/migrations/*.sql registry-db/convergence/seed-d1.sql
DPM_STATE_DB="sqlite:$tmp/reference" dpm-state schema main > "$tmp/catalog"
scope=registry-db/convergence/registry.json
DPM_STATE_DB="sqlite:$tmp/reference" dpm-state capture "$scope" before fixture "$tmp/a"
DPM_STATE_DB="sqlite:${databases[0]}" dpm-state capture "$scope" after fixture "$tmp/b"
if ! dpm-state compare "$scope" "$tmp/a" "$tmp/b" "$tmp/catalog" > "$tmp/receipt"; then
  jq '{schema_drift,access_drift,passed}' "$tmp/receipt"
  exit 1
fi
dpm-state verify "$scope" "$tmp/a" "$tmp/b" "$tmp/catalog" "$tmp/receipt"
echo 'Wrangler D1 and Rust replay agree.'
