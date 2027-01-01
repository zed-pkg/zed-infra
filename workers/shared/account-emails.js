/**
 * Email addresses that a person adds to their account themselves, and which
 * one is the main one.
 *
 * An added address is a row in `identities` with the provider "email". So it
 * counts like the verified address of any service: a sign-in with a service
 * that has verified it finds this account, and the same limits hold. It is no
 * way to sign in by itself, and no address opens an account without the code
 * from its authenticator app.
 */

import { connectIdentity, sha256Text, unixNow } from "./registry-db.js";

export const EMAIL_PROVIDER = "email";
export const EMAIL_CODE_SECONDS = 600;
/** Messages a day: for one person, to one address, and in all. They keep us from being used to annoy somebody. */
export const EMAIL_CODE_LIMITS = { person: 5, address: 3, all: 200 };
/** A code has only six digits, so each can be tried a few times. */
export const EMAIL_CODE_TRIES = 5;
const DAY = 86400;
const ADDRESS = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** The address as we keep it, or null when it is none that we can write to. */
export function parseEmail(text) {
  const email = String(text ?? "").trim().toLowerCase();
  return email.length <= 254 && ADDRESS.test(email) ? email : null;
}

const hashOf = (userId, email, code) => sha256Text(`zpkg-email:${userId}:${email}:${code}`);

/** Six digits, each number as likely as any other. */
function sixDigits() {
  const limit = 4294000000;
  for (;;) {
    const [number] = crypto.getRandomValues(new Uint32Array(1));
    if (number < limit) return String(number % 1e6).padStart(6, "0");
  }
}

/** A new code, or null when enough were sent in the last day. It replaces earlier ones for this address. */
export async function newEmailCode(db, userId, email, now = unixNow()) {
  const code = sixDigits();
  const { person, address, all } = EMAIL_CODE_LIMITS;
  const [, added] = await db.batch([
    db.prepare("DELETE FROM email_codes WHERE sent_at <= ?").bind(now - DAY),
    db
      .prepare(
        `INSERT INTO email_codes (user_id, email, code_sha256, sent_at) SELECT ?1, ?2, ?3, ?4
         WHERE (SELECT count(*) FROM email_codes WHERE user_id = ?1) < ?5
           AND (SELECT count(*) FROM email_codes WHERE email = ?2) < ?6
           AND (SELECT count(*) FROM email_codes) < ?7`,
      )
      .bind(userId, email, await hashOf(userId, email, code), now, person, address, all),
  ]);
  return added.meta.changes === 1 ? code : null;
}

/**
 * Add the address if `typed` is its code. Returns null, or `{ error }`:
 * "wrong_code", or what `connectIdentity` says.
 */
export async function addEmail(db, userId, email, typed, now = unixNow()) {
  const code = String(typed ?? "").replace(/[\s-]/g, "");
  if (!/^\d{6}$/.test(code)) return { error: "wrong_code" };
  // Counted before it is compared, so that tries at the same time count too.
  const row = await db
    .prepare(
      `UPDATE email_codes SET tries = tries + 1
       WHERE seq = (SELECT max(seq) FROM email_codes WHERE user_id = ?1 AND email = ?2) AND sent_at > ?3 AND tries < ?4
       RETURNING seq, code_sha256`,
    )
    .bind(userId, email, now - EMAIL_CODE_SECONDS, EMAIL_CODE_TRIES)
    .first();
  if (row?.code_sha256 !== (await hashOf(userId, email, code))) return { error: "wrong_code" };
  // It works once. The row stays, because it counts as a message.
  await db.prepare("UPDATE email_codes SET tries = ? WHERE seq = ?").bind(EMAIL_CODE_TRIES, row.seq).run();
  // The subject is in the audit log, which nobody can delete from, so it is not the address itself.
  const person = { provider: EMAIL_PROVIDER, subject: await sha256Text(email), login: email, email, emailVerified: true };
  return connectIdentity(db, userId, person, now);
}

/** SQL that is true when account ?1 has the address ?2, from a service or added here. */
const HAS_EMAIL = `EXISTS (SELECT 1 FROM identities i JOIN identity_emails e ON e.provider = i.provider AND e.subject = i.subject
  WHERE i.user_id = ?1 AND e.email = ?2)`;

export async function hasEmail(db, userId, email) {
  const row = await db.prepare(`SELECT ${HAS_EMAIL} AS found`).bind(userId, email).first();
  return Boolean(row.found);
}

/** The chosen main address, or null. It no longer counts when the account has lost it. */
export async function primaryEmail(db, userId) {
  const row = await db.prepare("SELECT primary_email FROM users WHERE id = ?").bind(userId).first();
  return row?.primary_email && (await hasEmail(db, userId, row.primary_email)) ? row.primary_email : null;
}

/** False when the account does not have this address. Only after a code from the authenticator app. */
export async function setPrimaryEmail(db, userId, email, now = unixNow()) {
  const [changed] = await db.batch([
    db.prepare(`UPDATE users SET primary_email = ?2 WHERE id = ?1 AND ${HAS_EMAIL}`).bind(userId, email),
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.email.primary', NULL, ?2 WHERE changes() = 1")
      .bind(now, userId),
  ]);
  return changed.meta.changes === 1;
}
