/**
 * Email addresses that a person adds to their account themselves, and which
 * one is the main one.
 *
 * An added address is a row in `identities` with the provider "email". So it
 * counts like the verified address of any service: a sign-in with a service
 * that has verified it finds this account, and the same limits hold. It is no
 * way to sign in by itself, and no address opens an account without the code
 * from its authenticator app.
 *
 * Whoever changes the addresses of an account has to read the inbox of its
 * primary one. So an address that a service brings along waits in `held_emails`
 * and counts for nothing until then.
 */

import { identitiesOf, sha256Text, unixNow } from "./registry-db.js";

export const EMAIL_PROVIDER = "email";
export const EMAIL_CODE_SECONDS = 600;
/** Messages a day: for one person, to one address, and in all. They keep us from being used to annoy somebody. */
export const EMAIL_CODE_LIMITS = { person: 10, address: 5, all: 200 };
/** The same for codes that let a service open an account. More in all, because without them nobody can sign in with another service. */
export const SIGN_IN_CODE_LIMITS = { person: 10, address: 5, all: 1000 };
/** The purpose of a code that lets this sign-in open an account which it has not opened before. */
export const openPurpose = ({ provider, subject }) => `open:${provider}:${subject}`;
const isSignIn = (purpose) => Number(purpose.startsWith("open:"));
/** A code has only six digits, so each can be tried a few times. */
export const EMAIL_CODE_TRIES = 5;
const DAY = 86400;
const ADDRESS = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

/** SQL that is true when a sign-in of this account has the address. Both arguments are SQL. */
const broughtSql = (user, email) => `EXISTS (SELECT 1 FROM identities own JOIN identity_emails had ON had.provider = own.provider AND had.subject = own.subject
  WHERE own.user_id = ${user} AND had.email = ${email})`;
/** SQL that is true when that address also counts for the account. */
export const hasEmailSql = (user, email) =>
  `(${broughtSql(user, email)} AND NOT EXISTS (SELECT 1 FROM held_emails held WHERE held.user_id = ${user} AND held.email = ${email}))`;
const BROUGHT = broughtSql("?1", "?2");
const HAS_EMAIL = hasEmailSql("?1", "?2");

/** The address as we keep it, or null when it is none that we can write to. */
export function parseEmail(text) {
  const email = String(text ?? "").trim().toLowerCase();
  return email.length <= 254 && ADDRESS.test(email) ? email : null;
}

/** `purpose` says what the code approves, so a code for one change does not approve another. */
const hashOf = (userId, email, purpose, code) => sha256Text(JSON.stringify(["zpkg-email", userId, email, purpose, code]));

/** Six digits, each number as likely as any other. */
function sixDigits() {
  const limit = 4294000000;
  for (;;) {
    const [number] = crypto.getRandomValues(new Uint32Array(1));
    if (number < limit) return String(number % 1e6).padStart(6, "0");
  }
}

/** A new code, or null when enough were sent in the last day. It replaces earlier ones of its kind for this address. */
export async function newEmailCode(db, userId, email, purpose, now = unixNow()) {
  const code = sixDigits();
  const signIn = isSignIn(purpose);
  const { person, address, all } = signIn ? SIGN_IN_CODE_LIMITS : EMAIL_CODE_LIMITS;
  const [, added] = await db.batch([
    db.prepare("DELETE FROM email_codes WHERE sent_at <= ?").bind(now - DAY),
    db
      .prepare(
        `INSERT INTO email_codes (user_id, email, code_sha256, sent_at, sign_in) SELECT ?1, ?2, ?3, ?4, ?8
         WHERE (SELECT count(*) FROM email_codes WHERE user_id = ?1 AND sign_in = ?8) < ?5
           AND (SELECT count(*) FROM email_codes WHERE email = ?2 AND sign_in = ?8) < ?6
           AND (SELECT count(*) FROM email_codes WHERE sign_in = ?8) < ?7`,
      )
      .bind(userId, email, await hashOf(userId, email, purpose, code), now, person, address, all, signIn),
  ]);
  return added.meta.changes === 1 ? code : null;
}

/**
 * Whether these are the codes that we mailed: `typed` is a list of
 * `[email, code]`. Returns what `useEmailCodes` takes, or null. Each call is one
 * of the few tries, but the codes still work afterwards.
 */
export async function checkEmailCodes(db, userId, purpose, typed, now = unixNow()) {
  const found = await Promise.all(
    typed.map(async ([email, text]) => {
      const code = String(text ?? "").replace(/[\s-]/g, "");
      if (!/^\d{6}$/.test(code)) return null;
      // Counted before it is compared, so that tries at the same time count too.
      const row = await db
        .prepare(
          `UPDATE email_codes SET tries = tries + 1
           WHERE seq = (SELECT max(seq) FROM email_codes WHERE user_id = ?1 AND email = ?2 AND sign_in = ?5) AND sent_at > ?3 AND tries < ?4
           RETURNING seq, code_sha256`,
        )
        .bind(userId, email, now - EMAIL_CODE_SECONDS, EMAIL_CODE_TRIES, isSignIn(purpose))
        .first();
      return row?.code_sha256 === (await hashOf(userId, email, purpose, code)) ? row.seq : null;
    }),
  );
  return found.includes(null) ? null : found;
}

/** True once for the same codes. The rows stay, because they count as messages. */
export async function useEmailCodes(db, checked) {
  const used = await db
    .prepare("UPDATE email_codes SET tries = ?2 WHERE tries < ?2 AND seq IN (SELECT CAST(value AS INTEGER) FROM json_each(?1))")
    .bind(JSON.stringify(checked), EMAIL_CODE_TRIES + 1)
    .run();
  return used.meta.changes === checked.length;
}

/** The address as a sign-in. The subject is in the audit log, which nobody can delete from, so it is not the address itself. */
export const emailPerson = async (email) => ({ provider: EMAIL_PROVIDER, subject: await sha256Text(email), login: email, email, emailVerified: true });

/** Each address that counts for the account, as `[email, providers]`. First the chosen one, or the main one of the oldest sign-in. */
export function addressesOf(identities, primary) {
  const found = new Map();
  const all = identities.flatMap(({ provider, emails }) => emails.filter(({ held }) => !held).map((email) => ({ ...email, provider })));
  for (const { email, provider } of [...all.filter(({ main }) => main), ...all.filter(({ main }) => !main)]) {
    found.set(email, (found.get(email) ?? new Set()).add(provider));
  }
  return [...found].sort(([a], [b]) => Number(b === primary) - Number(a === primary));
}

/** The address whose inbox approves changes, or null when the account has none. */
export async function mainEmail(db, userId) {
  const [identities, primary] = await Promise.all([identitiesOf(db, userId), primaryEmail(db, userId)]);
  return addressesOf(identities, primary)[0]?.[0] ?? null;
}

/** Whether a service of the account has verified this address, and it waits for its approval. */
export async function isHeld(db, userId, email) {
  return (await db.prepare(`SELECT 1 FROM held_emails WHERE user_id = ?1 AND email = ?2 AND ${BROUGHT}`).bind(userId, email).first()) !== null;
}


export async function hasEmail(db, userId, email) {
  const row = await db.prepare(`SELECT ${HAS_EMAIL} AS found`).bind(userId, email).first();
  return Boolean(row.found);
}

/** The chosen main address, or null. It no longer counts when the account has lost it. */
export async function primaryEmail(db, userId) {
  const row = await db.prepare("SELECT primary_email FROM users WHERE id = ?").bind(userId).first();
  return row?.primary_email && (await hasEmail(db, userId, row.primary_email)) ? row.primary_email : null;
}

/** False when the account does not have this address. Only after the approval in `accounts/src/emails.js`. */
export async function setPrimaryEmail(db, userId, email, now = unixNow()) {
  const [changed] = await db.batch([
    db.prepare(`UPDATE users SET primary_email = ?2 WHERE id = ?1 AND ${HAS_EMAIL}`).bind(userId, email),
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.email.primary', NULL, ?2 WHERE changes() = 1")
      .bind(now, userId),
    // Whoever lost the inbox of the old one waits for nothing any more.
    db.prepare("DELETE FROM lost_inboxes WHERE user_id = ?1 AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND primary_email = ?2)").bind(userId, email),
  ]);
  return changed.meta.changes === 1;
}
