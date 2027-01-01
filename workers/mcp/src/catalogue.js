/** What the tools read from the registry database. Only versions that can be newly installed count. */

import { isOtherRegistryName } from "../../shared/native-registry-catalog.js";
import { isPackageCoordinate, orgName, packageName, parsePackageName } from "../../shared/package-segment.js";

const AVAILABLE = "FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0 AND v.removed_at IS NULL";
/** SQL: the rowid of the newest version of package `p`. */
export const NEWEST = `(SELECT v.rowid ${AVAILABLE} ORDER BY v.received_at DESC, v.rowid DESC LIMIT 1)`;

const MAX_VERSIONS = 20;
const MAX_OWN = 100;

/** Reads `@org.project.name`, with or without its `@`, `org/project.name` or an older `org/name`, or gives null. */
export function parseName(text) {
  const wanted = text.trim();
  const [, org, name] = /^@?([^/]+)\/([^/]+)$/.exec(wanted) ?? [];
  const found = org === undefined ? (parsePackageName(wanted) ?? parsePackageName(`@${wanted}`)) : isPackageCoordinate(org, name) && { org, name };
  return found && !isOtherRegistryName(found.org) ? found : null;
}

const isoDay = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);

const summary = (env, row) => ({
  name: packageName(row.org, row.name),
  ...(row.description && { description: row.description }),
  latest: row.latest,
  page: `${env.SITE_URL}/packages/${row.org}/${row.name}`,
});

/** These packages in the same order, without those that cannot be installed. */
export async function summaries(env, wanted) {
  const { results } = await env.DB.prepare(
    `SELECT p.org, p.name, p.description, n.version AS latest FROM json_each(?1) AS wanted
     JOIN packages p ON p.org = wanted.value ->> 'org' AND p.name = wanted.value ->> 'name'
     JOIN versions n ON n.rowid = ${NEWEST} ORDER BY wanted.key`,
  )
    .bind(JSON.stringify(wanted))
    .all();
  return results.filter((row) => !isOtherRegistryName(row.org)).map((row) => summary(env, row));
}

/** One package with its latest versions, or null. */
export async function packageDetails(env, { org, name }) {
  const [found, versions] = await env.DB.batch([
    env.DB.prepare(
      `SELECT p.org, p.name, p.description, p.repo_url, o.verified_by IS NOT NULL AS verified, n.version AS latest, n.repo_check
       FROM packages p JOIN orgs o ON o.slug = p.org JOIN versions n ON n.rowid = ${NEWEST} WHERE p.org = ?1 AND p.name = ?2`,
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
      `SELECT p.org, p.name, p.description, n.version AS latest FROM org_members m JOIN packages p ON p.org = m.org
       JOIN versions n ON n.rowid = ${NEWEST} WHERE m.user_id = ?1 AND (?2 IS NULL OR m.org = ?2)
       ORDER BY p.updated_at DESC, p.org, p.name LIMIT ${MAX_OWN}`,
    ).bind(userId, tokenOrg),
  ]);
  return {
    organizations: orgs.results.map(({ org, role }) => ({ name: orgName(org), role })),
    packages: packages.results.map((row) => summary(env, row)),
  };
}
