/**
 * Codes that show that a domain is yours, sent to a mailbox there that only its
 * holder should have.
 *
 * A code works for the person who asked for it, for one domain and for a day.
 * So a stranger's code is of no use to whoever gets the message, and theirs
 * only reaches the stranger if they hand it over. We keep only its hash.
 */

import { saveDomainProof, sha256Text, unixNow } from "./registry-db.js";

/**
 * The names that certificate authorities may write to for the same purpose
 * (CA/Browser Forum, Baseline Requirements 3.2.2.4.4). Any other address at a
 * domain may be one of its users, as at gmail.com.
 */
export const MAILBOXES = ["admin", "administrator", "webmaster", "hostmaster", "postmaster"];
export const DOMAIN_CODE_SECONDS = 86400;
/** Messages a day: for one person, to one domain, and in all. They keep us from being used to annoy somebody. */
export const DOMAIN_CODE_LIMITS = { person: 5, domain: 3, all: 200 };
const CODE = /^zpkg-domain-[0-9a-f]{40}$/;

/** A new code, or null when enough were sent in the last day. */
export async function newDomainCode(db, userId, domain, now = unixNow()) {
  const code = `zpkg-domain-${[...crypto.getRandomValues(new Uint8Array(20))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const { person, domain: perDomain, all } = DOMAIN_CODE_LIMITS;
  const [, added] = await db.batch([
    db.prepare("DELETE FROM domain_codes WHERE expires_at <= ?").bind(now),
    db
      .prepare(
        `INSERT INTO domain_codes (code_sha256, user_id, domain, expires_at) SELECT ?1, ?2, ?3, ?4
         WHERE (SELECT count(*) FROM domain_codes WHERE user_id = ?2) < ?5
           AND (SELECT count(*) FROM domain_codes WHERE domain = ?3) < ?6
           AND (SELECT count(*) FROM domain_codes) < ?7`,
      )
      .bind(await sha256Text(code), userId, domain, now + DOMAIN_CODE_SECONDS, person, perDomain, all),
  ]);
  return added.meta.changes === 1 ? code : null;
}

/** Whether `text` is a code for this person and domain. If so, the domain counts as shown. */
export async function useDomainCode(db, userId, { domain, name }, text, now = unixNow()) {
  const code = String(text ?? "").trim().toLowerCase();
  if (!CODE.test(code)) return false;
  const found = await db
    .prepare("SELECT 1 FROM domain_codes WHERE code_sha256 = ? AND user_id = ? AND domain = ? AND expires_at > ?")
    .bind(await sha256Text(code), userId, domain, now)
    .first();
  if (found) await saveDomainProof(db, userId, { domain, name }, now);
  return Boolean(found);
}
