# Source from the two Zed comparison entry points with shell tracing disabled.
check_replica() {
  # Refuse arbitrary connection options and transaction poolers. Use a direct
  # Neon role URL with percent-encoded credentials and a verified certificate.
  local local_db='^postgres://postgres@127[.]0[.]0[.]1:[0-9]+/zed_(shadow_test|rehearsal)_[0-9_]+$'
  local hosted='^postgres(ql)?://[a-zA-Z0-9_.%-]+:[a-zA-Z0-9_.~%-]+@(ep-[a-z0-9-]+)[.][a-z0-9.-]+[.]neon[.]tech(:5432)?/[a-zA-Z0-9_-]+[?]sslmode=verify-full$'
  if [[ $ZED_NEON_READ_URL =~ $local_db ]]; then return 0; fi
  if [[ $ZED_NEON_READ_URL =~ $hosted && ${BASH_REMATCH[2]} != *-pooler ]]; then return 0; fi
  echo 'Expected a direct verified Neon reader or the local test database' >&2
  return 1
}

verify_evidence() {
  local dir=$1
  shift
  # Failed comparisons can carry useful diagnostics. Only publish a success
  # receipt after the independent reverse-order scan also passed.
  if ! dpm-state compare "$@" > "$dir/comparison.json"; then return 1; fi
  dpm-state verify "$@" "$dir/comparison.json" || return 1
  mv -- "$dir/comparison.json" "$dir/receipt.json"
}
