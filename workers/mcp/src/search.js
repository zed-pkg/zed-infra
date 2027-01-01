/** Search by meaning and by text, as one list. */

import { findOrgs, fuse } from "../../shared/catalogue-search.js";
import { searchPackages } from "../../shared/registry-db.js";
import { parseName, summaries } from "./catalogue.js";
import { embedQuery } from "./embed.js";

const TEXT_MATCHES = 20;
/** The most that Vectorize gives with metadata. Many, because several can be of one org. */
const NEAREST = 50;
/**
 * The index always has a nearest package, however far away. With the real
 * model, packages that only had a short description scored 0.70 and more for
 * what fitted, and up to 0.665 for what did not.
 */
const LEAST_SCORE = 0.68;

/** The packages nearest to `query` as `{ org, name }`, or null when the model or the index is down. */
export async function nearest(env, query) {
  try {
    const { matches } = await env.VECTORS.query(await embedQuery(env, query), { topK: NEAREST, returnMetadata: "all" });
    return matches.filter(({ score }) => score >= LEAST_SCORE).map(({ metadata }) => ({ org: metadata.org, name: metadata.name }));
  } catch (error) {
    console.error("search by meaning failed", error);
    return null;
  }
}

async function byText(env, query) {
  const { items } = await searchPackages(env.DB, query, TEXT_MATCHES);
  return items.map(({ org, project, name }) => ({ org, name: project ? `${project}.${name}` : name }));
}

/** `{ packages, complete }`. Without the model or the index, what the text search finds is still an answer. */
export async function search(env, query, limit) {
  const [meaning, text] = await Promise.all([nearest(env, query), byText(env, query)]);
  const keyOf = ({ org, name }) => `${org}/${name}`;
  const exact = parseName(query);
  const found = fuse([meaning ?? [], text], keyOf);
  const ranked = exact ? [exact, ...found.filter((item) => keyOf(item) !== keyOf(exact))] : found;
  return { packages: (await summaries(env, ranked)).slice(0, limit), complete: meaning !== null };
}

/** `{ orgs, complete }`, in the same way. */
export async function searchOrgs(env, query, limit) {
  const meaning = await nearest(env, query);
  return { orgs: await findOrgs(env.DB, query, meaning, limit), complete: meaning !== null };
}
