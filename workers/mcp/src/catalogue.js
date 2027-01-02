/** What the tools read from the registry database. Only versions that can be newly installed count. */

import { AVAILABLE, NEWEST } from "../../shared/catalogue-search.js";
import { isOtherRegistryName } from "../../shared/native-registry-catalog.js";
import { hasPage, packagesFindable } from "../../shared/org-privacy.js";
import { MOVE_READY } from "../../shared/registry-db.js";
import { isPackageCoordinate, orgName, packageName, parsePackageName } from "../../shared/package-segment.js";

const MAX_VERSIONS = 20;
const MAX_OWN = 100;
const MAX_IN_ORG = 50;
/** The scan of version `n` of package `p`. */
const SCAN = "LEFT JOIN version_scans s ON s.org = p.org AND s.name = p.name AND s.version = n.version";

/** Reads `@org.project.name`, with or without its `@`, `org/project.name` or an older `org/name`, or gives null. */
export function parseName(text) {
  const wanted = text.trim();
  const [, org, name] = /^@?([^/]+)\/([^/]+)$/.exec(wanted) ?? [];
  const found = org === undefined ? (parsePackageName(wanted) ?? parsePackageName(`@${wanted}`)) : isPackageCoordinate(org, name) && { org, name };
  return found && !isOtherRegistryName(found.org) ? found : null;
}

const isoDay = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);

/** Descriptions come from strangers. Letters that people cannot see could carry a message to the model alone. */
export const plainText = (text) => text.replace(/[\p{Cf}\p{Co}\p{Cn}]|(?![\n\t])\p{Cc}/gu, "");

const summary = (env, row) => ({
  name: packageName(row.org, row.name),
  ...(row.description && { description: plainText(row.description) }),
  latest: row.latest,
  security: row.level ?? "not_scanned",
  page: `${env.SITE_URL}/packages/${row.org}/${row.name}`,
});

/** These packages in the same order, without those that cannot be installed or that their org keeps out of searches. */
export async function summaries(env, wanted) {
  const { results } = await env.DB.prepare(
    `SELECT p.org, p.name, p.description, n.version AS latest, s.level FROM json_each(?1) AS wanted
     JOIN packages p ON p.org = wanted.value ->> 'org' AND p.name = wanted.value ->> 'name'
     JOIN versions n ON n.rowid = ${NEWEST} ${SCAN} WHERE ${packagesFindable("p.org")} ORDER BY wanted.key`,
  )
    .bind(JSON.stringify(wanted))
    .all();
  return results.filter((row) => !isOtherRegistryName(row.org)).map((row) => summary(env, row));
}

/** One package with its latest versions, or null. */
export async function packageDetails(env, { org, name }) {
  const [found, versions] = await env.DB.batch([
    env.DB.prepare(
      `SELECT p.org, p.name, p.description, p.repo_url, p.moved_to_org, p.moved_to_name, ${MOVE_READY} AS move_ready, o.verified_by IS NOT NULL AS verified, n.version AS latest, n.repo_check, s.level
       FROM packages p JOIN orgs o ON o.slug = p.org JOIN versions n ON n.rowid = ${NEWEST} ${SCAN} WHERE p.org = ?1 AND p.name = ?2`,
    ).bind(org, name),
    env.DB.prepare(
      `SELECT v.version, v.sha256, v.size, v.received_at FROM packages p JOIN versions v ON v.org = p.org AND v.name = p.name
       WHERE p.org = ?1 AND p.name = ?2 AND v.yanked = 0 AND v.removed_at IS NULL
       ORDER BY v.received_at DESC, v.rowid DESC LIMIT ${MAX_VERSIONS}`,
    ).bind(org, name),
  ]);
  const [row] = found.results;
  if (!row) return null;
  return {
    ...summary(env, row),
    // Only once something can be installed under the new name.
    ...(row.move_ready === 1 && { moved_to: packageName(row.moved_to_org, row.moved_to_name) }),
    ...(row.repo_url && { repository: row.repo_url }),
    repository_proven: row.repo_check === "proven",
    organization_verified: row.verified === 1,
    versions: versions.results.map(({ version, sha256, size, received_at }) => ({ version, published: isoDay(received_at), size, sha256 })),
  };
}

/** Packages in this person's organizations. A token for one organization shows only that one. */
export async function ownPackages(env, { userId, tokenOrg }) {
  const [orgs, packages] = await env.DB.batch([
    env.DB.prepare("SELECT org, role FROM org_members WHERE user_id = ?1 AND (?2 IS NULL OR org = ?2) ORDER BY org").bind(userId, tokenOrg),
    env.DB.prepare(
      `SELECT p.org, p.name, p.description, n.version AS latest, s.level FROM org_members m JOIN packages p ON p.org = m.org
       JOIN versions n ON n.rowid = ${NEWEST} ${SCAN} WHERE m.user_id = ?1 AND (?2 IS NULL OR m.org = ?2)
       ORDER BY p.updated_at DESC, p.org, p.name LIMIT ${MAX_OWN}`,
    ).bind(userId, tokenOrg),
  ]);
  return {
    organizations: orgs.results.map(({ org, role }) => ({ name: orgName(org), role })),
    packages: packages.results.map((row) => summary(env, row)),
  };
}

/** What `findOrgs` found, for an answer. */
export const orgSummary = (env, { slug, verified, packages, near = [] }) => ({
  name: orgName(slug),
  name_verified: verified,
  // Null when the org does not show its packages.
  ...(packages !== null && { packages }),
  ...(near.length > 0 && { matching_packages: near.map((name) => packageName(slug, name)) }),
  page: `${env.SITE_URL}/orgs/${slug}`,
});

/** One org with its packages, the last changed first, or null while it has none to install or shows nothing. */
export async function orgDetails(env, org) {
  if (isOtherRegistryName(org)) return null;
  const [found, packages] = await env.DB.batch([
    env.DB.prepare(
      `SELECT o.slug, o.verified_by IS NOT NULL AS verified, iif(o.show_packages = 1, count(*), NULL) AS packages FROM orgs o JOIN packages p ON p.org = o.slug
       WHERE o.slug = ?1 AND ${hasPage()} AND EXISTS (SELECT 1 ${AVAILABLE}) GROUP BY o.slug`,
    ).bind(org),
    env.DB.prepare(
      `SELECT p.org, p.name, p.description, n.version AS latest, s.level FROM packages p JOIN versions n ON n.rowid = ${NEWEST} ${SCAN}
       WHERE p.org = ?1 ORDER BY p.updated_at DESC, p.name LIMIT ${MAX_IN_ORG}`,
    ).bind(org),
  ]);
  const [row] = found.results;
  return row ? { ...orgSummary(env, { ...row, verified: row.verified === 1 }), newest: row.packages === null ? [] : packages.results.map((one) => summary(env, one)) } : null;
}

/** A version that anybody can install, the newest one if none is named, or null. */
export async function installable(env, { org, name }, version) {
  return env.DB.prepare(
    `SELECT v.version, v.sha256, v.size FROM packages p JOIN versions v ON v.org = p.org AND v.name = p.name
     WHERE p.org = ?1 AND p.name = ?2 AND v.yanked = 0 AND v.removed_at IS NULL AND (?3 IS NULL OR v.version = ?3)
     ORDER BY v.received_at DESC, v.rowid DESC LIMIT 1`,
  )
    .bind(org, name, version ?? null)
    .first();
}
