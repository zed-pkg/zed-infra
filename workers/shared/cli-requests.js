/**
 * How a program gets a token that its person allows in the browser, in the way
 * of RFC 8628: the program shows a short code and waits, and the person checks
 * the code and confirms with a passkey or their authenticator app.
 */

import { createToken, MAX_TOKEN_DAYS, memberRole, randomSecret, sha256Text, TOKEN_SCOPES, unixNow } from "./registry-db.js";
import { isOrg } from "./package-segment.js";

export const REQUEST_SECONDS = 600;
/** How long a program waits between two questions. */
export const POLL_SECONDS = 3;
/** Open requests: of one network, so that nobody can use up the others, and in all. */
export const MAX_OPEN = { network: 10, all: 10000 };
/** No vowels, so that no words come out, and nothing that looks like something else. */
const LETTERS = "BCDFGHJKLMNPQRSTVWXZ";

function newCode() {
  let code = "";
  while (code.length < 8) {
    // 240 is a multiple of 20, so every letter is as likely as any other.
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) if (byte < 240 && code.length < 8) code += LETTERS[byte % 20];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** As the person may type it, or null. */
export function parseCode(text) {
  const code = String(text ?? "").toUpperCase().replace(/[^A-Z]/g, "");
  return code.length === 8 && [...code].every((letter) => LETTERS.includes(letter)) ? `${code.slice(0, 4)}-${code.slice(4)}` : null;
}

/**
 * What to count an address by. One connection has a whole /64 of IPv6, so that
 * counts as one.
 */
export function networkOf(address) {
  if (!address.includes(":")) return address;
  const [front, back] = address.toLowerCase().split("::");
  const groups = (text) => (text ? text.split(":") : []);
  const [first, last] = [groups(front), groups(back)];
  const all = back === undefined ? first : [...first, ...Array(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last];
  return all.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

/** Requests that are over. They hold a hash of a network address, so they go away also when nobody asks again. */
export const forgetExpired = (db, now = unixNow()) => db.prepare("DELETE FROM cli_requests WHERE expires_at <= ?").bind(now);

/** `{ secret, code }`, or `{ error }` in words for the person at the program. `address` is where the program is. */
export async function askForToken(db, asked, address, now = unixNow()) {
  const { name, org = null, scopes, days } = asked ?? {};
  if (typeof name !== "string" || !/^[^\p{C}]{1,64}$/u.test(name.trim())) return { error: "The name must have 1 to 64 characters." };
  if (org !== null && !isOrg(org)) return { error: "That is not the name of an organization." };
  if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) return { error: `A token lasts 1 to ${MAX_TOKEN_DAYS} days.` };
  if (!Array.isArray(scopes) || scopes.length === 0 || new Set(scopes).size !== scopes.length || !scopes.every((scope) => TOKEN_SCOPES.includes(scope))) {
    return { error: `Choose from these permissions: ${TOKEN_SCOPES.join(", ")}.` };
  }
  if (org !== null && scopes.includes("claim")) return { error: "Only a token for all organizations can claim a new one." };
  const [secret, code] = [randomSecret(), newCode()];
  const [, added] = await db.batch([
    forgetExpired(db, now),
    db
      .prepare(
        `INSERT INTO cli_requests (device_sha256, code, name, org, scopes, days, expires_at, network_sha256) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
         WHERE (SELECT count(*) FROM cli_requests WHERE network_sha256 = ?8) < ${MAX_OPEN.network}
           AND (SELECT count(*) FROM cli_requests) < ${MAX_OPEN.all} ON CONFLICT DO NOTHING`,
      )
      .bind(await sha256Text(secret), code, name.trim(), org, scopes.join(" "), days, now + REQUEST_SECONDS, await sha256Text(networkOf(address))),
  ]);
  return added.meta.changes === 1 ? { secret, code } : { error: "Too many programs are asking just now. Try again in some minutes." };
}

/** The request that waits under this code, or null. */
export async function findRequest(db, code, now = unixNow()) {
  const row = await db
    .prepare("SELECT code, name, org, scopes, days FROM cli_requests WHERE code = ? AND user_id IS NULL AND refused = 0 AND expires_at > ?")
    .bind(code, now)
    .first();
  return row && { ...row, scopes: row.scopes.split(" ") };
}

/** Whether this person may give what it asks for. */
export const mayAllow = async (db, userId, { org }) => org === null || (await memberRole(db, userId, org)) !== null;

/** The person has decided. False when the request is over. Allow only after a passkey or a code. */
export async function decide(db, userId, code, allowed, now = unixNow()) {
  const done = await db
    .prepare("UPDATE cli_requests SET user_id = ?2, refused = ?3 WHERE code = ?1 AND user_id IS NULL AND refused = 0 AND expires_at > ?4")
    .bind(code, allowed ? userId : null, allowed ? 0 : 1, now)
    .run();
  return done.meta.changes === 1;
}

/** `{ token, name, days }` once, or `{ error }` with a name from RFC 8628. */
export async function fetchToken(db, secret, now = unixNow()) {
  if (typeof secret !== "string") return { error: "expired_token" };
  const hash = await sha256Text(secret);
  const row = await db.prepare("SELECT user_id, refused FROM cli_requests WHERE device_sha256 = ? AND expires_at > ?").bind(hash, now).first();
  if (!row) return { error: "expired_token" };
  if (row.user_id === null && row.refused === 0) return { error: "authorization_pending" };
  // Two programs with the same secret: one of them gets the token.
  const taken = await db
    .prepare("DELETE FROM cli_requests WHERE device_sha256 = ? RETURNING user_id, refused, name, org, scopes, days")
    .bind(hash)
    .first();
  if (!taken) return { error: "expired_token" };
  if (taken.refused) return { error: "access_denied" };
  const { name, org, days } = taken;
  const made = await createToken(db, taken.user_id, { name, org, days, scopes: taken.scopes.split(" ") }, now);
  return made.error ? { error: made.error } : { token: made.secret, name, days };
}
