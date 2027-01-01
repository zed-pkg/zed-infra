/**
 * Keeps the vector index up to date. Publishing knows nothing of this: a
 * schedule looks for packages whose newest version is not indexed, so a model
 * that is down never stops a publish, and what failed is tried again.
 */

import { readArchive } from "../../shared/archive-files.js";
import { packageName } from "../../shared/package-segment.js";
import { NEWEST } from "./catalogue.js";
import { embedPackage, MODEL } from "./embed.js";

const PER_RUN = 20;
const MAX_GONE = 100;
/** A larger package is found by its name and description only. */
const MAX_ARCHIVE_BYTES = 5 * 1024 * 1024;
/** The model reads 8,192 tokens, and in some languages a character is one. */
const MAX_README_CHARS = 6000;
const README = /^pkg\/readme(?:\.(?:md|markdown|rst|txt))?$/i;
const FIRST_RETRY = 300;
const LAST_RETRY = 24 * 3600;

/** Vector ids hold at most 64 bytes, and names can be longer. */
export async function vectorId(org, name) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${org}/${name}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The README in the archive, or "" when it has none that we can read. */
async function readme(env, { sha256, size }) {
  if (size > MAX_ARCHIVE_BYTES) return "";
  for (const extension of ["tar.gz", "zip"]) {
    const response = await env.CDN.fetch(`https://cdn.zpkg.net/artifacts/${sha256}.${extension}`);
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`the CDN answered ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    try {
      const file = readArchive(bytes).find(({ path }) => README.test(path));
      return file ? new TextDecoder().decode(file.data).slice(0, MAX_README_CHARS) : "";
    } catch {
      return "";
    }
  }
  throw new Error("the CDN does not have the file");
}

async function addOne(env, row, now) {
  const { org, name, version } = row;
  try {
    const text = [row.description, await readme(env, row)].filter(Boolean).join("\n\n");
    const values = await embedPackage(env, packageName(org, name), text || "no description");
    await env.VECTORS.upsert([{ id: await vectorId(org, name), values, metadata: { org, name } }]);
    await env.DB.prepare(
      `INSERT INTO package_vectors (org, name, version, model) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT DO UPDATE SET version = ?3, model = ?4, tries = 0, retry_at = NULL`,
    )
      .bind(org, name, version, MODEL)
      .run();
    return true;
  } catch (error) {
    console.error(`could not index ${org}/${name} ${version}`, error);
    const wait = Math.min(LAST_RETRY, FIRST_RETRY * 2 ** Math.min(row.tries, 10));
    await env.DB.prepare(
      `INSERT INTO package_vectors (org, name, tries, retry_at) VALUES (?1, ?2, 1, ?3)
       ON CONFLICT DO UPDATE SET tries = tries + 1, retry_at = ?3`,
    )
      .bind(org, name, now + wait)
      .run();
    return false;
  }
}

/** Packages that cannot be installed any more. A search would skip them, but they would take up places. */
async function dropGone(env) {
  const { results } = await env.DB.prepare(
    `SELECT p.org, p.name FROM package_vectors p WHERE ${NEWEST} IS NULL LIMIT ${MAX_GONE}`,
  ).all();
  if (results.length === 0) return 0;
  await env.VECTORS.deleteByIds(await Promise.all(results.map(({ org, name }) => vectorId(org, name))));
  await env.DB.batch(
    results.map(({ org, name }) => env.DB.prepare("DELETE FROM package_vectors WHERE org = ? AND name = ?").bind(org, name)),
  );
  return results.length;
}

export async function updateIndex(env, now = Math.floor(Date.now() / 1000)) {
  const { results } = await env.DB.prepare(
    `SELECT p.org, p.name, p.description, n.version, n.sha256, n.size, coalesce(x.tries, 0) AS tries
     FROM packages p JOIN versions n ON n.rowid = ${NEWEST}
     LEFT JOIN package_vectors x ON x.org = p.org AND x.name = p.name
     WHERE (x.version IS NOT n.version OR x.model IS NOT ?1) AND coalesce(x.retry_at, 0) <= ?2
     ORDER BY n.received_at LIMIT ${PER_RUN}`,
  )
    .bind(MODEL, now)
    .all();
  let added = 0;
  // One at a time: an unpacked archive can take a good part of the memory.
  for (const row of results) added += Number(await addOne(env, row, now));
  return { added, failed: results.length - added, dropped: await dropGone(env) };
}
