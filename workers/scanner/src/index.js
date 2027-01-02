/**
 * Scans the versions that have no scan by the current rules: those from before
 * there were scans, those whose scan could not be saved when they were
 * published, and all of them after the rules have changed.
 *
 * It has a Worker of its own because it unpacks files from strangers. It has no
 * address, and no access to the bucket: it reads files like everybody else.
 * What it finds is shown, and nothing is withdrawn because of it.
 */

import { scanArchive, SCAN_RULES } from "../../shared/package-scan.js";
import { unixNow } from "../../shared/registry-db.js";
import { saveScan } from "../../shared/version-scans.js";

const PER_RUN = 20;
const FIRST_RETRY = 300;
const LAST_RETRY = 24 * 3600;

async function download(env, sha256) {
  for (const extension of ["tar.gz", "zip"]) {
    const response = await env.CDN.fetch(`https://cdn.zpkg.net/artifacts/${sha256}.${extension}`);
    if (response.status === 200) return new Uint8Array(await response.arrayBuffer());
    await response.body?.cancel();
    if (response.status !== 404) throw new Error(`the CDN answered ${response.status}`);
  }
  throw new Error("the CDN does not have the file");
}

async function scanOne(env, { tries, sha256, ...route }, now) {
  const { org, name, version } = route;
  try {
    const scan = await scanArchive(await download(env, sha256), route);
    await saveScan(env.DB, route, scan, now);
    if (scan.level === "high") console.warn(`${org}/${name} ${version} has findings of the level high`);
    return true;
  } catch (error) {
    console.error(`could not scan ${org}/${name} ${version}`, error);
    const wait = Math.min(LAST_RETRY, FIRST_RETRY * 2 ** Math.min(tries, 10));
    await env.DB.prepare(
      `INSERT INTO version_scans (org, name, version, tries, retry_at) VALUES (?1, ?2, ?3, 1, ?4)
       ON CONFLICT (org, name, version) DO UPDATE SET tries = version_scans.tries + 1, retry_at = ?4`,
    )
      .bind(org, name, version, now + wait)
      .run();
    return false;
  }
}

/** The newest first, because those are what people install. */
export async function scanMissing(env, now = unixNow()) {
  const { results } = await env.DB.prepare(
    `SELECT v.org, v.name, v.version, v.sha256, coalesce(s.tries, 0) AS tries
     FROM versions v LEFT JOIN version_scans s ON s.org = v.org AND s.name = v.name AND s.version = v.version
     WHERE v.removed_at IS NULL AND s.rules IS NOT ?1 AND coalesce(s.retry_at, 0) <= ?2
     ORDER BY v.rowid DESC LIMIT ${PER_RUN}`,
  )
    .bind(SCAN_RULES, now)
    .all();
  let scanned = 0;
  // One at a time: an unpacked archive can take a good part of the memory.
  for (const row of results) scanned += Number(await scanOne(env, row, now));
  return { scanned, failed: results.length - scanned };
}

export default {
  async scheduled(event, env) {
    const { scanned, failed } = await scanMissing(env);
    if (scanned + failed > 0) console.log(`scanned ${scanned} versions, ${failed} failed`);
  },
};
