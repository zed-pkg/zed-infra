#!/usr/bin/env bash
# Run only on a trusted revision. No provider key is passed to the SQL replay.
set -euo pipefail
cd "$(dirname "$0")"
: "${D1_READ_TOKEN:?}" "${CLOUDFLARE_ACCOUNT_ID:?}" "${D1_DATABASE_ID:?}"
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
env -u D1_READ_TOKEN dpm-state materialize "$tmp/expected.db" ../migrations/*.sql
env -u D1_READ_TOKEN DPM_STATE_DB="sqlite:$tmp/expected.db" dpm-state schema main | jq -eS . >"$tmp/desired"
diff -u d1-catalog.json "$tmp/desired"
dpm-state d1-schema | jq -eS . >"$tmp/live"
diff -u d1-catalog.json "$tmp/live"
