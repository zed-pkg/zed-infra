# Registry migration gate

The deploy workflow waits for a credential-free rehearsal before Wrangler
applies the existing D1 migration files. This gate exercises the complete
migration history. D1 stays authoritative for metadata and R2 for artifact
existence. No Worker is switched to Neon. The Postgres schema in desired.sql
is a proposed replica projection for packages and versions only.

## Change the registry

1. Add a forward SQL file to the existing migrations directory. Preserve
   filenames and order, including both files numbered 0011.
2. Update the mirror DDL, registry.json, and synthetic rows together when the
   projection changes. Every column in packages and versions must be mapped.
   The mirror preserves integer precision, composite keys, nullable metadata
   and the yanked flag. User credentials, sessions and token hashes stay out.
3. Put the pinned Rust dpm and dpm-state on PATH. The immutable Git revision
   is in the registry-convergence workflow. Run
   `bash workers/registry-db/convergence/pilot.sh --sqlite-only` for D1 replay.
4. For the full pilot run the same command without the flag on a disposable
   loopback PostgreSQL instance. PGPORT defaults to 5432. The test needs a
   local postgres role that can create and drop throwaway databases plus jq
   and psql. It creates a fresh, randomly named database. Do not point a
   local port forward at another environment.
5. Inspect the generated plan and checks. The pilot refuses destructive and
   manual changes, rehearses with DPM, requires the reviewed checksum on apply,
   and checks an empty second diff. It tests an intentionally changed size
   and mismatched cutoffs. The Postgres manifest is captured after the
   zero-diff check for this synthetic run only.

## Review the D1 catalog

The checked-in `d1-catalog.json` pins every user table, index, trigger and
view, including objects outside the cross-engine data projection. To propose
an intentional catalog change, run this from the convergence directory with
the pinned Rust tools on PATH.

```bash
set -euo pipefail
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
dpm-state materialize "$tmp/db" ../migrations/*.sql
DPM_STATE_DB="sqlite:$tmp/db" dpm-state schema main | jq -eS . > "$tmp/new.json"
cp "$tmp/new.json" d1-catalog.json
git diff -- d1-catalog.json
```

Review the changed object names against the forward SQL and the compatibility
requirements of existing Workers. Commit both files together. CI never
regenerates the approved file. A digest identifies a changed definition,
and the SQL explains what changed.

## Compare a real replica

Obtain a consistent D1 export and restore it on an isolated system. Verify
the restore and its replication watermark. Stop concurrent ingestion or use
a matching frozen Neon branch at exactly that watermark. The engine cannot
establish a common checkpoint from two arbitrary live databases.

Create an approved Postgres manifest using `dpm-state schema zed_mirror` with
DPM_STATE_DB set to an independently provisioned reference including roles
and grants. Review and pin the manifest. Set ZED_NEON_READ_URL to a direct,
read-only mirror connection, and set ZED_D1_CUT and ZED_NEON_CUT from the two
independent checkpoint records. Then run

```bash
bash workers/registry-db/convergence/reconcile.sh restored.db approved.json new-evidence
```

The restored D1 catalog must match the migration replay. The manifest,
composite keys, every mapped cell and product invariants must agree. A failed
command blocks promotion. Keep the output directory private. A receipt is
verification evidence and cannot be used to recover data. Reconcile R2
artifacts through the existing registry backup and recovery procedures.

## Scheduled inspection

Every day at 06:43 UTC the workflow repeats the synthetic checks. Set the
repository variables CLOUDFLARE_ACCOUNT_ID and ZPKG_REGISTRY_D1_ID plus the
secret ZPKG_REGISTRY_D1_READ_TOKEN to enable read-only D1 catalog comparison.
Use a dedicated identity. The script issues a fixed catalog query and never
executes a migration remotely. A missing identity is explicitly marked
NOT EXECUTED. Partial configuration fails. A changed declaration can reflect
formatting, so review it before deciding whether to add a corrective migration.
No scheduled job reads production rows or applies repairs.

## Wrangler parity

Run `npm ci --ignore-scripts --prefix workers` and then
`bash workers/registry-db/convergence/wrangler-local.sh`. This applies every
migration with the locked Wrangler in a fresh, temporary local D1 store.
The Rust verifier compares the resulting catalog, including indexes and
constraints, and every projected field against its own fresh replay. It
ignores differences in SQL comments outside literals and identifiers.
The test refuses ambiguous local database paths and never uses a remote binding.

## Verify the public Neon shadow

There are two different projections. Choose the one corresponding to the
approved destination.

| Script | Source | PostgreSQL target |
| --- | --- | --- |
| compare-public.sh | Separate public D1 catalogue with explicit revisions and removal records | zpkg_shadow.versions and its migration ledger |
| reconcile.sh | Full restored registry D1 | Proposed private zed_mirror packages and versions |

The public catalogue matches the event receiver in PR #209. The two SQL files
are identical to that revision. Never copy the private projection into the
public shadow. There is no reliable revision or explicit visibility decision
in a raw registry dump. The operator must obtain the public projection from
an authorized producer at a consistent barrier. A daily backup timestamp or
rowid cannot supply that barrier.

Build the locked adapter and run the public rehearsal from the repo root,
with the pinned DPM binaries, jq, psql, Node 24 and a disposable PostgreSQL
server on loopback. This creates a fresh local Wrangler D1 store and a throwaway
PostgreSQL database. No hosted credentials are needed.

```bash
set -euo pipefail
npm ci --ignore-scripts --prefix workers
dir=workers/registry-db/convergence
cargo build --locked --manifest-path "$dir/Cargo.toml"
export PATH="$PWD/$dir/target/debug:$PATH"
bash "$dir/test-public.sh"
```

The Rust adapter accepts exactly the public coordinate, revision, state,
digest and size fields. The loader is restricted to a marked local scratch
database and checks every existing key for exact equality. It commits at
most 100 rows per transaction. On failure, restart from the same immutable
snapshot. It scans again and skips identical rows. Conflicts abort the batch.
The rehearsal checks a failed second batch, restart, idempotence, stale cuts,
ledger modification, changed revisions and a missing removal marker.

For read-only verification use a separately reviewed DPM schema and access
manifest for zpkg_shadow, generated from an approved reference. Set
ZED_D1_CUT and ZED_NEON_CUT from independent checkpoint records. Supply
ZED_NEON_READ_URL through the secret manager as a direct Neon URL with a
dedicated read-only role, percent-encoded credentials and only the query
parameter `sslmode=verify-full`. Both scripts reject pooled endpoints.
Run the following against an immutable SQLite restore of the public binding.

```bash
bash workers/registry-db/convergence/compare-public.sh public.db approved.json evidence
```

Treat evidence as sensitive. The scripts require a new directory and publish
receipt.json only after the independent verification pass. On failure,
comparison.json may contain a partial or rejected comparison. Check the exit
code. A missing source, empty projection or unknown ledger cannot pass.
The ledger comparison covers each migration name and checksum. Its applied
time is intentionally variable. The adapter version here supports exactly
0001_version_catalogue.sql. Extend the expected ledger and tests before adding
a migration. No hosted writer or replication job is installed.
