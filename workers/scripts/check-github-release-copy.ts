/**
 * After a deploy: a file that the CDN took from a GitHub release is the same
 * file, and the registry still answers for npm.
 *
 *   node workers/scripts/check-github-release-copy.ts <folder> <address at GitHub>
 *
 * The folder holds what the deploy downloaded just before.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

interface Downloads {
  /** The release's own note about the file. */
  sidecar: { sha256: string; size: number; download_url: string };
  npm: { versions: unknown };
  direct: Uint8Array;
  proxied: Uint8Array;
}

/** What to print, or an error that says what differs. */
export function checkCopy({ sidecar, npm, direct, proxied }: Downloads, address: string) {
  const sha256 = createHash("sha256").update(direct).digest("hex");
  const differs = (what: string, found: unknown, wanted: unknown) => new Error(`${what}: found ${found}, and expected ${wanted}`);

  if (Buffer.compare(direct, proxied) !== 0) throw new Error("Cloudflare CDN bytes differ from GitHub");
  if (sidecar.sha256 !== sha256) throw differs("SHA-256 in the release", sidecar.sha256, sha256);
  if (sidecar.size !== direct.length) throw differs("size in the release", sidecar.size, direct.length);
  if (sidecar.download_url !== address) throw differs("address in the release", sidecar.download_url, address);
  // A list, or an object with the versions as its keys.
  const versions = Array.isArray(npm.versions) ? npm.versions : Object.keys(npm.versions ?? {});
  if (!versions.includes("1.3.0")) throw new Error(`npm/left-pad has no version 1.3.0: ${JSON.stringify(npm)}`);
  return { ok: true, sha256, bytes: direct.length };
}

if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [folder, address] = process.argv.slice(2);
  if (!folder || !address) throw new Error("usage: check-github-release-copy.ts <folder> <address at GitHub>");
  const json = async (name: string) => JSON.parse(await readFile(join(folder, name), "utf8"));
  const [sidecar, npm, direct, proxied] = await Promise.all([
    json("github-sidecar.json"),
    json("npm.json"),
    readFile(join(folder, "github-asset.tar.gz")),
    readFile(join(folder, "cdn-asset.tar.gz")),
  ]);
  console.log(JSON.stringify(checkCopy({ sidecar, npm, direct, proxied }, address), null, 2));
}
