/**
 * The second step of a sign-in: six digits from an authenticator app (TOTP,
 * RFC 6238), or a recovery code for somebody who lost their phone.
 *
 * The app and we share a secret, so unlike a password it cannot be kept as a
 * hash. It is encrypted with the Worker secret TOTP_KEY, so a copy of the
 * database alone is of no use.
 *
 * Every code is counted in D1 before it is compared. Cloudflare's rate limits
 * count in each of its locations separately, so many requests at once from
 * several places could pass them.
 */

import { sha256Text, unixNow } from "./registry-db.js";

const STEP_SECONDS = 30;
/** A code also counts for the 30 seconds before and after its own, for clocks that differ. */
const STEPS_APART = [0, -1, 1];
/** From this many codes in a row without a right one, each has to wait twice as long as the one before. */
export const FREE_TRIES = 5;
const MAX_WAIT_SECONDS = 86400;
/** SQL: a minute, and twice as long after each further try. */
const WAITS = Array.from({ length: Math.ceil(Math.log2(MAX_WAIT_SECONDS / 60)) }, (_, n) =>
  `WHEN tries + 1 = ${FREE_TRIES + n} THEN ?2 + ${60 * 2 ** n}`).join(" ");
export const RECOVERY_CODES = 10;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Base32 as authenticator apps write it, in lower case. */
export function base32(bytes) {
  let text = "";
  let [held, bits] = [0, 0];
  for (const byte of bytes) {
    held = ((held << 8) | byte) & 0xfff;
    for (bits += 8; bits >= 5; bits -= 5) text += ALPHABET[(held >> (bits - 5)) & 31];
  }
  return bits > 0 ? text + ALPHABET[(held << (5 - bits)) & 31] : text;
}

const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

async function cipherKey(key, use) {
  const bytes = fromBase64(key ?? "");
  if (bytes.length !== 32) throw new Error("TOTP_KEY must be 32 bytes in base64");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [use]);
}

/** A secret for a new app, encrypted. */
export async function newSecret(key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const secret = crypto.getRandomValues(new Uint8Array(20));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cipherKey(key, "encrypt"), secret);
  return `${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

export async function openSecret(key, text) {
  const [iv, sealed] = text.split(".").map(fromBase64);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await cipherKey(key, "decrypt"), sealed));
}

/** The six digits for one period of 30 seconds. */
export async function codeAt(secret, step) {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(step));
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new DataView(await crypto.subtle.sign("HMAC", key, counter.buffer));
  const number = mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff;
  return String(number % 1e6).padStart(6, "0");
}

const plain = (typed) => String(typed ?? "").replace(/[\s-]/g, "").toLowerCase();

/** The period that this code belongs to, or null when it is wrong now. `sealed` is from `newSecret`. */
export async function stepOf(key, sealed, typed, now = unixNow()) {
  const secret = await openSecret(key, sealed);
  const present = Math.floor(now / STEP_SECONDS);
  for (const apart of STEPS_APART) {
    if ((await codeAt(secret, present + apart)) === plain(typed)) return present + apart;
  }
  return null;
}

/** What an app needs, as text to type and as the address in the QR code. */
export async function forApp(key, sealed, label) {
  const text = base32(await openSecret(key, sealed)).toUpperCase();
  return { text, address: `otpauth://totp/zpkg:${encodeURIComponent(label)}?secret=${text}&issuer=zpkg` };
}

/** The account's app, with how many recovery codes are left, or null. */
export const authenticatorOf = (db, userId) =>
  db
    .prepare(
      `SELECT label, added_at, new_secret, (SELECT count(*) FROM recovery_codes WHERE user_id = a.user_id) AS recovery
       FROM authenticators a WHERE user_id = ?`,
    )
    .bind(userId)
    .first();

/** New recovery codes in place of the old ones, while `allowed` holds. That is SQL, where ?1 is the account and ?3 is `value`. */
async function recoveryCodes(db, userId, allowed, value) {
  const codes = Array.from({ length: RECOVERY_CODES }, () => base32(crypto.getRandomValues(new Uint8Array(10))));
  const hashes = JSON.stringify(await Promise.all(codes.map(sha256Text)));
  return {
    codes: codes.map((code) => code.match(/.{4}/g).join("-")),
    statements: [
      db.prepare(`DELETE FROM recovery_codes WHERE user_id = ?1 AND ${allowed}`).bind(userId, hashes, value),
      db
        .prepare(`INSERT INTO recovery_codes (user_id, code_sha256) SELECT ?1, value FROM json_each(?2) WHERE ${allowed}`)
        .bind(userId, hashes, value),
    ],
  };
}

const HAS_SECRET = "EXISTS (SELECT 1 FROM authenticators WHERE user_id = ?1 AND secret = ?3)";

const log = (db, now, userId, action, sealed) =>
  db
    .prepare(`INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?2, ?1, ?4, NULL, ?1 WHERE ${HAS_SECRET}`)
    .bind(userId, now, sealed, action);

/**
 * Give an account its first app, whose code for `step` was right. Returns the
 * recovery codes, which nobody can see again, or null when it has an app.
 */
export async function addAuthenticator(db, userId, { secret, label, step }, now = unixNow()) {
  const { codes, statements } = await recoveryCodes(db, userId, HAS_SECRET, secret);
  const [added] = await db.batch([
    db
      .prepare("INSERT INTO authenticators (user_id, secret, label, last_step, added_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(userId, secret, label, step, now),
    ...statements,
    log(db, now, userId, "user.authenticator.add", secret),
  ]);
  return added.meta.changes === 1 ? codes : null;
}

/** Begin with another app. The present one works until the first code from the new one. */
export async function prepareReplacement(db, key, userId) {
  await db.prepare("UPDATE authenticators SET new_secret = ? WHERE user_id = ?").bind(await newSecret(key), userId).run();
}

/** The new app's code for `step` was right. Ends all sessions but `session`, and returns new recovery codes, or null. */
export async function replaceAuthenticator(db, userId, { secret, step, session }, now = unixNow()) {
  const { codes, statements } = await recoveryCodes(db, userId, HAS_SECRET, secret);
  const [replaced] = await db.batch([
    db
      .prepare(
        `UPDATE authenticators SET secret = new_secret, new_secret = NULL, last_step = ?3, tries = 0, retry_at = 0, added_at = ?4
         WHERE user_id = ?1 AND new_secret = ?2`,
      )
      .bind(userId, secret, step, now),
    ...statements,
    db
      .prepare(`DELETE FROM sessions WHERE user_id = ?1 AND token_sha256 <> ?2 AND ${HAS_SECRET}`)
      .bind(userId, await sha256Text(session), secret),
    log(db, now, userId, "user.authenticator.replace", secret),
  ]);
  return replaced.meta.changes === 1 ? codes : null;
}

export async function newRecoveryCodes(db, userId, now = unixNow()) {
  const { codes, statements } = await recoveryCodes(db, userId, "?3 = 1", 1);
  await db.batch([
    ...statements,
    db.prepare("INSERT INTO audit_log (at, actor, action, org, subject) VALUES (?1, ?2, 'user.recovery.new', NULL, ?2)").bind(now, userId),
  ]);
  return codes;
}

/**
 * Whether this is the account's code now. Returns `{}`, `{ recovery: true }` for
 * a recovery code, or `{ error }`: "wrong", "used", or "wait" with `seconds`.
 *
 * Nobody guesses a recovery code, so those are not counted. They also let the
 * owner in while somebody else's wrong codes make the app wait.
 */
export async function checkCode(db, key, userId, typed, now = unixNow()) {
  const code = plain(typed);
  if (/^[a-z2-7]{16}$/.test(code)) {
    const [used] = await db.batch([
      db.prepare("DELETE FROM recovery_codes WHERE user_id = ? AND code_sha256 = ?").bind(userId, await sha256Text(code)),
      db
        .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.recovery.use', NULL, ?2 WHERE changes() = 1")
        .bind(now, userId),
    ]);
    return used.meta.changes === 1 ? { recovery: true } : { error: "wrong" };
  }
  if (!/^\d{6}$/.test(code)) return { error: "wrong" };
  const counted = await db
    .prepare(
      `UPDATE authenticators SET tries = tries + 1,
         retry_at = CASE WHEN tries + 1 < ${FREE_TRIES} THEN 0 ${WAITS} ELSE ?2 + ${MAX_WAIT_SECONDS} END
       WHERE user_id = ?1 AND retry_at <= ?2 RETURNING secret`,
    )
    .bind(userId, now)
    .first();
  if (!counted) {
    const row = await db.prepare("SELECT retry_at FROM authenticators WHERE user_id = ?").bind(userId).first();
    return row ? { error: "wait", seconds: Math.max(1, row.retry_at - now) } : { error: "wrong" };
  }
  const step = await stepOf(key, counted.secret, code, now);
  if (step === null) return { error: "wrong" };
  // Two requests with the same code: one of them gets in.
  const used = await db
    .prepare("UPDATE authenticators SET last_step = ?2, tries = 0, retry_at = 0 WHERE user_id = ?1 AND last_step < ?2 AND secret = ?3")
    .bind(userId, step, counted.secret)
    .run();
  return used.meta.changes === 1 ? {} : { error: "used" };
}
