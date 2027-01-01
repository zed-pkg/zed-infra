/**
 * Codes that give a reserved name to its owner.
 *
 * Somebody writes to the operator, who checks that they speak for the company
 * and sends them a code. It works once, for one org, for 20 days, and for
 * whoever enters it. So it has to go to an address that only the company has.
 * We keep only its hash.
 */

import { isOtherRegistryName } from "./native-registry-catalog.js";
import { collisionKey, isLevel } from "./package-segment.js";
import { sha256Text, unixNow } from "./registry-db.js";

export const CODE_SECONDS = 20 * 86400;
const CODE = /^zpkg-org-[0-9a-f]{40}$/;

/** SQL: nobody holds the org, and no other spelling of it exists. */
const isFree = (org, key) =>
  `NOT EXISTS (SELECT 1 FROM orgs o WHERE o.collision_key = ${key}
     AND (o.slug <> ${org} OR EXISTS (SELECT 1 FROM org_members WHERE org = o.slug)))`;

/** `operators` is a list of `provider:subject`, separated by spaces. */
export async function isOperator(db, userId, operators) {
  const { results } = await db.prepare("SELECT provider || ':' || subject AS identity FROM identities WHERE user_id = ?").bind(userId).all();
  const listed = new Set((operators ?? "").split(" ").filter(Boolean));
  return results.some(({ identity }) => listed.has(identity));
}

/** A new code for `org`, as `{ code, expiresAt }`. An earlier one for it stops working. */
export async function issueCode(db, operatorId, org, now = unixNow()) {
  if (!isLevel(org) || isOtherRegistryName(org)) return { error: "invalid_org" };
  const key = collisionKey(org);
  if (!(await db.prepare(`SELECT 1 WHERE ${isFree("?1", "?2")}`).bind(org, key).first())) return { error: "org_taken" };
  const code = `zpkg-org-${[...crypto.getRandomValues(new Uint8Array(20))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const expiresAt = now + CODE_SECONDS;
  await db.batch([
    db.prepare("UPDATE org_codes SET ended_at = ?2 WHERE org = ?1 AND ended_at IS NULL").bind(org, now),
    db
      .prepare("INSERT INTO org_codes (code_sha256, org, issued_by, issued_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(await sha256Text(code), org, operatorId, now, expiresAt),
    db.prepare("INSERT INTO audit_log (at, actor, action, org, subject) VALUES (?1, ?2, 'org.code', ?3, ?3)").bind(now, operatorId, org),
  ]);
  return { code, expiresAt };
}

/** The codes that still work. */
export async function openCodes(db, now = unixNow()) {
  const { results } = await db
    .prepare("SELECT org, issued_at, expires_at FROM org_codes WHERE ended_at IS NULL AND expires_at > ? ORDER BY issued_at DESC LIMIT 200")
    .bind(now)
    .all();
  return results;
}

export async function cancelCode(db, org, now = unixNow()) {
  await db.prepare("UPDATE org_codes SET ended_at = ?2 WHERE org = ?1 AND ended_at IS NULL").bind(org, now).run();
}

/**
 * Make this person the owner of the org that the code is for: `{ org }`, or
 * null. The first statement decides and uses the code up. The others act only
 * for the person who used it, and only while the org has no members.
 */
export async function useCode(db, userId, text, now = unixNow()) {
  const code = String(text ?? "").trim().toLowerCase();
  if (!CODE.test(code)) return null;
  const hash = await sha256Text(code);
  const found = await db.prepare("SELECT org FROM org_codes WHERE code_sha256 = ?").bind(hash).first();
  if (!found) return null;
  const { org } = found;
  const key = collisionKey(org);
  const mine = `EXISTS (SELECT 1 FROM org_codes WHERE code_sha256 = ?1 AND used_by = ?2 AND org = ?3)
    AND NOT EXISTS (SELECT 1 FROM org_members WHERE org = ?3)`;
  const [used] = await db.batch([
    db
      .prepare(
        `UPDATE org_codes SET ended_at = ?4, used_by = ?2
         WHERE code_sha256 = ?1 AND org = ?3 AND ended_at IS NULL AND expires_at > ?4
           AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND disabled_at IS NULL) AND ${isFree("?3", "?5")}`,
      )
      .bind(hash, userId, org, now, key),
    db
      .prepare(`INSERT INTO orgs (slug, collision_key, created_at, id) SELECT ?3, ?5, ?4, ?6 WHERE ${mine} ON CONFLICT DO NOTHING`)
      .bind(hash, userId, org, now, key, crypto.randomUUID()),
    db.prepare(`UPDATE orgs SET verified_by = 'operator' WHERE slug = ?3 AND ${mine}`).bind(hash, userId, org),
    db
      .prepare(`INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?4, ?2, 'org.code.use', ?3, ?3 WHERE ${mine}`)
      .bind(hash, userId, org, now),
    db.prepare(`INSERT INTO org_members (org, user_id, role) SELECT ?3, ?2, 'owner' WHERE ${mine} ON CONFLICT DO NOTHING`).bind(hash, userId, org),
  ]);
  return used.meta.changes === 1 ? { org } : null;
}
