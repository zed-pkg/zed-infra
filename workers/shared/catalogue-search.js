/**
 * Finding packages and orgs by what they do, for the website, the registry and
 * the MCP server.
 *
 * Only the MCP Worker has the model and the vector index. The others ask it
 * over a service binding and get names back. Every name is looked up in D1
 * before it is shown, so the index can never bring back what was withdrawn.
 */

import { isOtherRegistryName } from "./native-registry-catalog.js";
import { splitPackageSegment } from "./package-segment.js";

/** SQL for the versions of package `p` that can be newly installed. */
export const AVAILABLE = "FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0 AND v.removed_at IS NULL";
/** SQL: the rowid of the newest version of package `p`. */
export const NEWEST = `(SELECT v.rowid ${AVAILABLE} ORDER BY v.received_at DESC, v.rowid DESC LIMIT 1)`;

/** Nobody waits longer than this for the better answer. */
const MEANING_MS = 2500;
/** The usual constant for joining ranked lists. A higher one makes the first places count less. */
const RANK_OFFSET = 60;
const MAX_ORGS = 50;
/** How many of an org's packages to name as the reason that it was found. */
const MAX_REASONS = 3;

/** The packages nearest in meaning as `{ org, name }`, nearest first, or null when that search is down. */
export async function nearInMeaning(env, query) {
  if (!env.SEARCH || query.trim() === "") return null;
  try {
    const response = await env.SEARCH.fetch("https://mcp.zpkg.net/near", {
      method: "POST",
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(MEANING_MS),
    });
    if (response.status === 200) return (await response.json()).packages;
    await response.body?.cancel();
    console.error(`search by meaning answered ${response.status}`);
  } catch (error) {
    console.error("search by meaning failed", error);
  }
  return null;
}

/** Ranked lists as one. What is high in several of them comes first. */
export function fuse(lists, keyOf) {
  const scores = new Map();
  for (const list of lists) {
    list.forEach((item, rank) => {
      const key = keyOf(item);
      const before = scores.get(key);
      scores.set(key, { item: before?.item ?? item, score: (before?.score ?? 0) + 1 / (RANK_OFFSET + rank) });
    });
  }
  return [...scores.values()].sort((a, b) => b.score - a.score).map(({ item }) => item);
}

/** These packages in the same order and in the form of `searchPackages`, without those that cannot be installed. */
export async function packagesAt(db, refs) {
  if (refs.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT p.org, p.name, p.description, n.version AS latest FROM json_each(?1) AS wanted
       JOIN packages p ON p.org = wanted.value ->> 'org' AND p.name = wanted.value ->> 'name'
       JOIN versions n ON n.rowid = ${NEWEST} ORDER BY wanted.key`,
    )
    .bind(JSON.stringify(refs))
    .all();
  return results
    .filter(({ org }) => !isOtherRegistryName(org))
    .map(({ org, name, description, latest }) => ({ org, ...levels(name), ...(description !== null && { description }), latest }));
}

const levels = (segment) => {
  const { project, name } = splitPackageSegment(segment);
  return project === null ? { name } : { project, name };
};

/**
 * Orgs whose name has `query` in it, and those with a package near it in
 * meaning. An org says nothing about itself here, so what it does is what its
 * packages do: it counts as near as its nearest package. In a trial with the
 * real model that told orgs apart better than one vector for all packages of an
 * org, which blurs an org that does several things.
 *
 * `near` is the answer of `nearInMeaning`. Only orgs with a package to install
 * are found, as on the public pages.
 */
export async function findOrgs(db, query, near, limit = MAX_ORGS) {
  const wanted = query.trim().replace(/^@/, "").toLowerCase();
  const reasons = new Map();
  for (const { org, name } of near ?? []) reasons.set(org, [...(reasons.get(org) ?? []), name]);
  const [named, close] = await db.batch([
    db
      .prepare(`${ORGS} AND instr(o.slug, ?1) > 0 GROUP BY o.slug ORDER BY o.slug = ?1 DESC, length(o.slug), o.slug LIMIT ${MAX_ORGS}`)
      .bind(wanted),
    db.prepare(`${ORGS} AND o.slug IN (SELECT value FROM json_each(?1)) GROUP BY o.slug`).bind(JSON.stringify([...reasons.keys()])),
  ]);
  // Nobody can install these, and they may still be in the index for a moment.
  const installable = new Set((await packagesAt(db, near ?? [])).map(({ org, project, name }) => `${org}/${project ? `${project}.` : ""}${name}`));
  const byName = new Map(close.results.map((row) => [row.slug, row]));
  const order = [...reasons.keys()].filter((org) => byName.has(org) && reasons.get(org).some((name) => installable.has(`${org}/${name}`)));
  const found = fuse([named.results, order.map((org) => byName.get(org))], ({ slug }) => slug);
  // A search for a name means that org, whatever is near it.
  const exact = found.filter(({ slug }) => slug === wanted);
  return [...exact, ...found.filter(({ slug }) => slug !== wanted)]
    .filter(({ slug }) => !isOtherRegistryName(slug))
    .slice(0, limit)
    .map((row) => ({
      ...row,
      verified: row.verified === 1,
      near: (reasons.get(row.slug) ?? []).filter((name) => installable.has(`${row.slug}/${name}`)).slice(0, MAX_REASONS),
    }));
}

const ORGS = `SELECT o.slug, o.verified_by IS NOT NULL AS verified, count(*) AS packages, max(p.updated_at) AS updated_at
  FROM packages p JOIN orgs o ON o.slug = p.org WHERE EXISTS (SELECT 1 ${AVAILABLE})`;
