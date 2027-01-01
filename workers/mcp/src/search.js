/** Search by meaning and by text, as one list. */

import { searchPackages } from "../../shared/registry-db.js";
import { parseName, summaries } from "./catalogue.js";
import { embedQuery } from "./embed.js";

const CANDIDATES = 20;
/**
 * The index always has a nearest package, however far away. In a first try,
 * what fitted scored 0.68 and more, and what did not about 0.53.
 */
const LEAST_SCORE = 0.6;
/** The usual constant for joining ranked lists. A higher one makes the first places count less. */
const RANK_OFFSET = 60;

async function byMeaning(env, query) {
  const { matches } = await env.VECTORS.query(await embedQuery(env, query), { topK: CANDIDATES, returnMetadata: "all" });
  return matches.filter(({ score }) => score >= LEAST_SCORE).map(({ metadata }) => ({ org: metadata.org, name: metadata.name }));
}

async function byText(env, query) {
  const { items } = await searchPackages(env.DB, query, CANDIDATES);
  return items.map(({ org, project, name }) => ({ org, name: project ? `${project}.${name}` : name }));
}

/** `{ packages, complete }`. Without the model or the index, what the text search finds is still an answer. */
export async function search(env, query, limit) {
  const [meaning, text] = await Promise.all([
    byMeaning(env, query).catch((error) => {
      console.error("search by meaning failed", error);
      return null;
    }),
    byText(env, query),
  ]);
  const scores = new Map();
  for (const list of [meaning ?? [], text]) {
    list.forEach((item, rank) => {
      const key = `${item.org}/${item.name}`;
      const score = (scores.get(key)?.score ?? 0) + 1 / (RANK_OFFSET + rank);
      scores.set(key, { item, score });
    });
  }
  const exact = parseName(query);
  // More than any two first places together.
  if (exact) scores.set(`${exact.org}/${exact.name}`, { item: exact, score: 1 });
  const ranked = [...scores.values()].sort((a, b) => b.score - a.score).map(({ item }) => item);
  return { packages: (await summaries(env, ranked)).slice(0, limit), complete: meaning !== null };
}
