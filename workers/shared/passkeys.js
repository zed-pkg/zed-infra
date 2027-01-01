/**
 * The passkeys of an account. One is enough to sign in: the device holds the
 * key, and it has checked a fingerprint, a face or a PIN before it signs.
 *
 * Every signature is for a challenge that we made for one purpose, and that
 * works once. So a signature for signing in cannot approve anything else.
 */

import { randomSecret, sha256Text, unixNow } from "./registry-db.js";
import { challengeIn, checkSignature, newCredential } from "./webauthn.js";

export const MAX_PASSKEYS = 10;
export const CHALLENGE_SECONDS = 300;

/** What a device has to sign, in base64url. `userId` is null when nobody is signed in. */
export async function newChallenge(db, purpose, userId = null, now = unixNow()) {
  const challenge = randomSecret();
  await db.batch([
    db.prepare("DELETE FROM passkey_challenges WHERE expires_at <= ?").bind(now),
    db
      .prepare("INSERT INTO passkey_challenges (challenge_sha256, purpose, user_id, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Text(challenge), purpose, userId, now + CHALLENGE_SECONDS),
  ]);
  return challenge;
}

/** True once for each challenge. */
async function takeChallenge(db, challenge, purpose, userId, now) {
  if (!challenge) return false;
  const taken = await db
    .prepare("DELETE FROM passkey_challenges WHERE challenge_sha256 = ? AND purpose = ? AND user_id IS ? AND expires_at > ?")
    .bind(await sha256Text(challenge), purpose, userId, now)
    .run();
  return taken.meta.changes === 1;
}

export async function passkeysOf(db, userId) {
  const { results } = await db
    .prepare("SELECT credential_id AS id, name, added_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY added_at, credential_id")
    .bind(userId)
    .all();
  return results;
}

/** Null when it was added, or "not_confirmed" or "too_many". `site` is `{ origin, host }`. */
export async function addPasskey(db, userId, name, answer, site, now = unixNow()) {
  const challenge = challengeIn(answer?.client, { type: "webauthn.create", origin: site.origin });
  if (!(await takeChallenge(db, challenge, "add", userId, now))) return "not_confirmed";
  const found = await newCredential(answer, site);
  if (!found) return "not_confirmed";
  const [added] = await db.batch([
    db
      .prepare(
        `INSERT INTO passkeys (credential_id, user_id, public_key, algorithm, name, counter, added_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
         WHERE (SELECT count(*) FROM passkeys WHERE user_id = ?2) < ${MAX_PASSKEYS} ON CONFLICT DO NOTHING`,
      )
      .bind(found.id, userId, found.publicKey, found.algorithm, name, found.counter, now),
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.passkey.add', NULL, ?3 WHERE changes() = 1")
      .bind(now, userId, found.id),
  ]);
  return added.meta.changes === 1 ? null : "too_many";
}

/**
 * The id of the account whose passkey signed `answer`, or null. `userId` is who
 * is signed in, and then only their own passkeys count.
 */
export async function usePasskey(db, purpose, userId, answer, site, now = unixNow()) {
  const challenge = challengeIn(answer?.client, { type: "webauthn.get", origin: site.origin });
  if (!(await takeChallenge(db, challenge, purpose, userId, now))) return null;
  const row = await db
    .prepare(
      `SELECT p.user_id, p.public_key AS publicKey, p.algorithm FROM passkeys p JOIN users u ON u.id = p.user_id
       WHERE p.credential_id = ?1 AND u.disabled_at IS NULL AND (?2 IS NULL OR p.user_id = ?2)`,
    )
    .bind(String(answer.id ?? ""), userId)
    .first();
  const signed = row && (await checkSignature(answer, row, site));
  if (!signed) return null;
  // A counter that does not grow means that somebody has copied the key.
  const used = await db
    .prepare("UPDATE passkeys SET counter = ?2, last_used_at = ?3 WHERE credential_id = ?1 AND (counter < ?2 OR (counter = 0 AND ?2 = 0))")
    .bind(answer.id, signed.counter, now)
    .run();
  return used.meta.changes === 1 ? row.user_id : null;
}

export async function removePasskey(db, userId, id, now = unixNow()) {
  await db.batch([
    db.prepare("DELETE FROM passkeys WHERE credential_id = ? AND user_id = ?").bind(id, userId),
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.passkey.remove', NULL, ?3 WHERE changes() = 1")
      .bind(now, userId, id),
  ]);
}
