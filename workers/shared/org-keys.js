/**
 * The keys an org signs its packages with, and the check of an upload.
 *
 * As long as an org has an active key, nobody can publish to it without a
 * signature of such a key, whatever their token. A stolen token is then not
 * enough. So a token cannot change keys either: an owner does that on the
 * website, soon after signing in with the second factor.
 *
 * `zed` makes the signature (`src/publisher_keys.rs`) and checks it again at
 * every install. What is signed is `VersionAttestationV1` of zed-interfaces.
 */

import { unixNow } from "./registry-db.js";

const ALGORITHM = "ed25519";
const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;
const MAX_KEYS = 50;
const MAX_SIGNATURES = 5;
export const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** The bytes of a multibase base58btc text, or null unless there are exactly `length`. */
export function decodeBase58(text, length) {
  if (typeof text !== "string" || text[0] !== "z" || text.length > 2 * length + 1) return null;
  let number = 0n;
  let zeros = 0;
  for (const letter of text.slice(1)) {
    const digit = ALPHABET.indexOf(letter);
    if (digit < 0) return null;
    if (number === 0n && digit === 0) zeros += 1;
    number = number * 58n + BigInt(digit);
  }
  const bytes = [];
  for (; number > 0n; number >>= 8n) bytes.unshift(Number(number & 255n));
  return zeros + bytes.length === length ? new Uint8Array([...Array(zeros).fill(0), ...bytes]) : null;
}

const iso = (seconds) => new Date(seconds * 1000).toISOString();

/** All keys of an org, the oldest first, as `PublisherKeyV1`. */
export async function orgKeys(db, org) {
  const { results } = await db.prepare("SELECT * FROM org_keys WHERE org = ? ORDER BY enrolled_at, key_id").bind(org).all();
  return results.map((row) => ({
    key_id: row.key_id,
    algorithm: ALGORITHM,
    public_key_multibase: row.public_key,
    state: row.state,
    enrolled_at: iso(row.enrolled_at),
    ...(row.state === "revoked" && { revoked_reason: `reported as stolen on ${iso(row.ended_at).slice(0, 10)}` }),
  }));
}

const OWNS = "EXISTS (SELECT 1 FROM org_members WHERE org = ?1 AND user_id = ?2 AND role = 'owner')";
const isOwner = async (db, userId, org) => (await db.prepare(`SELECT ${OWNS} AS yes`).bind(org, userId).first("yes")) === 1;
const log = (db, now, userId, action, org, keyId) =>
  db
    .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() = 1")
    .bind(now, userId, action, org, keyId);

/** Add a key. `{ error }` when it was not added. */
export async function addKey(db, userId, org, keyId, publicKey, now = unixNow()) {
  if (!(await isOwner(db, userId, org))) return { error: "not_an_owner" };
  if (!KEY_ID.test(keyId)) return { error: "invalid_key_id" };
  if (!(await importKey(publicKey))) return { error: "invalid_key" };
  const [added] = await db.batch([
    db
      .prepare(
        `INSERT INTO org_keys (org, key_id, public_key, enrolled_at, enrolled_by) SELECT ?1, ?3, ?4, ?5, ?2
         WHERE ${OWNS} AND (SELECT count(*) FROM org_keys WHERE org = ?1) < ${MAX_KEYS} ON CONFLICT DO NOTHING`,
      )
      .bind(org, userId, keyId, publicKey, now + 1),
    log(db, now, userId, "key.add", org, keyId),
  ]);
  if (added.meta.changes === 1) return {};
  const known = await db.prepare("SELECT 1 FROM org_keys WHERE org = ? AND (key_id = ? OR public_key = ?)").bind(org, keyId, publicKey).first();
  return { error: known ? "key_exists" : "too_many_keys" };
}

/** `state` is `retired` or `revoked`. There is no way back: the same key cannot be added again. */
export async function endKey(db, userId, org, keyId, state, now = unixNow()) {
  const from = { retired: "state = 'active'", revoked: "state <> 'revoked'" }[state];
  const [ended] = await db.batch([
    db.prepare(`UPDATE org_keys SET state = ?4, ended_at = ?5 WHERE org = ?1 AND key_id = ?3 AND ${from} AND ${OWNS}`).bind(org, userId, keyId, state, now),
    log(db, now, userId, { retired: "key.retire", revoked: "key.revoke" }[state], org, keyId),
  ]);
  return ended.meta.changes === 1;
}

async function importKey(publicKey) {
  const bytes = decodeBase58(publicKey, PUBLIC_KEY_BYTES);
  return bytes && crypto.subtle.importKey("raw", bytes, { name: "Ed25519" }, false, ["verify"]).catch(() => null);
}

/** The signed bytes. The order of the fields is a part of the format. */
export function signedBytes(org, levels, meta) {
  return new TextEncoder().encode(
    JSON.stringify({
      org,
      ...(levels.project !== undefined && { project: levels.project }),
      name: levels.name,
      version: meta.manifest.package.version,
      sha256: meta.sha256,
      size: meta.size,
      format: meta.format ?? "tar.gz",
      vcs_tag: meta.vcs_tag,
      vcs_commit: typeof meta.vcs_commit === "string" ? meta.vcs_commit : "",
      published_at: meta.published_at,
      ...(Array.isArray(meta.mirrors) && meta.mirrors.length > 0 && { mirrors: meta.mirrors }),
    }),
  );
}

/**
 * Why an upload to an org with these keys must be refused, as `{ error, detail }`,
 * or null. `meta` has passed `validatePublishMeta`. Without an active key
 * nothing is checked, and anything may come.
 */
export async function signatureProblem(keys, org, levels, meta) {
  const active = keys.filter(({ state }) => state === "active");
  if (active.length === 0) return null;
  const names = active.map(({ key_id: id }) => id).join(", ");
  const signatures = Array.isArray(meta.signatures) ? meta.signatures : [];
  if (signatures.length === 0) {
    return {
      error: "signature_required",
      detail: `${org} signs its packages, so this needs a signature. Run \`zed publish\` on a computer that has one of its keys: ${names}`,
    };
  }
  if (signatures.length > MAX_SIGNATURES) return { error: "invalid_signature", detail: `a version may have at most ${MAX_SIGNATURES} signatures` };
  const signed = signedBytes(org, levels, meta);
  for (const signature of signatures) {
    const key = active.find(({ key_id: id }) => id === signature?.key_id);
    if (!key) {
      const ended = keys.find(({ key_id: id }) => id === signature?.key_id);
      const why = ended ? `the key ${ended.key_id} is ${ended.state}` : "it is signed with a key that is not registered";
      return { error: "invalid_signature", detail: `${why}. ${org} signs with: ${names}` };
    }
    const bytes = signature.algorithm === ALGORITHM ? decodeBase58(signature.signature_multibase, SIGNATURE_BYTES) : null;
    if (!bytes || !(await crypto.subtle.verify({ name: "Ed25519" }, await importKey(key.public_key_multibase), bytes, signed))) {
      return { error: "invalid_signature", detail: `the signature does not fit this package and the key ${key.key_id}` };
    }
  }
  return null;
}
