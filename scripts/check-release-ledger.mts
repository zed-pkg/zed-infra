/**
 * Whether the release ledger is the one that this certification was written
 * for: 19 packages, made with the same API and CLI that we build.
 *
 *   node scripts/check-release-ledger.mts <ledger> <API commit> <CLI commit>
 *
 * The rest of the ledger is checked by production_package_roundtrip.py, which
 * reads it before it publishes anything.
 */

import { readFile } from "node:fs/promises";

const PACKAGES = 19;

const [path, api, cli] = process.argv.slice(2);
if (!path || !api || !cli) throw new Error("usage: check-release-ledger.mts <ledger> <API commit> <CLI commit>");

const ledger = JSON.parse(await readFile(path, "utf8"));
const expected = { packages: PACKAGES, registry_api_sha: api, zed_cli_sha: cli };
const found = { packages: ledger.packages?.length, registry_api_sha: ledger.registry_api_sha, zed_cli_sha: ledger.zed_cli_sha };
if (JSON.stringify(found) !== JSON.stringify(expected)) {
  throw new Error(`this is another ledger: found ${JSON.stringify(found)}, and expected ${JSON.stringify(expected)}`);
}
console.log(`the ledger has ${PACKAGES} packages for API ${api} and CLI ${cli}`);
