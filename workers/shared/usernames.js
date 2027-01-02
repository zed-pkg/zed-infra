/**
 * The username of an account, such as `alex-work`. Names at GitHub and the
 * others are not unique, and one person's accounts all have the same one.
 *
 * A username proves nothing. In particular it gives no right to the org of that
 * name, which takes the proofs in `claimOrg`. But people could take it for
 * that org, so the names of orgs are left to their members.
 */

import { isOtherRegistryName } from "./native-registry-catalog.js";
import { usernameKey } from "./package-segment.js";
import { RESERVED_ORGS, unixNow } from "./registry-db.js";

export const MIN_USERNAME = 3;
export const MAX_USERNAME = 30;
export const CHANGE_SECONDS = 30 * 86400;

/** More names that would read as ours. */
const RESERVED = new Set([
  "abuse", "account", "accounts", "administrator", "anonymous", "billing", "contact", "everyone", "help", "info",
  "moderator", "nobody", "null", "operator", "owner", "postmaster", "registry", "security", "staff", "team",
  "undefined", "unknown", "webmaster", "zedpkg", "zpkgnet",
]);

/** What people type, as we keep it. */
export const cleanUsername = (typed) => String(typed ?? "").trim().replace(/^@/, "").toLowerCase();

const isUsername = (name) =>
  name.length >= MIN_USERNAME && name.length <= MAX_USERNAME && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && /[a-z]/.test(name);

/**
 * Why this account (null for a new one) cannot have this username, or null:
 * "invalid_username", "username_reserved", "username_taken" or "username_is_org".
 */
export async function usernameRefusal(db, userId, username) {
  if (!isUsername(username)) return "invalid_username";
  const key = usernameKey(username);
  if ([username, key].some((name) => RESERVED.has(name) || RESERVED_ORGS.has(name) || isOtherRegistryName(name))) return "username_reserved";
  const found = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM usernames WHERE collision_key = ?1 AND user_id IS NOT ?2) AS taken,
         EXISTS (SELECT 1 FROM reserved_orgs WHERE name = ?1) AS reserved,
         EXISTS (SELECT 1 FROM orgs o WHERE replace(o.collision_key, '-', '') = ?1
           AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org = o.slug AND m.user_id = ?2)) AS org`,
    )
    .bind(key, userId)
    .first();
  if (found.taken) return "username_taken";
  if (found.reserved) return "username_reserved";
  return found.org ? "username_is_org" : null;
}

/** A free username like this name at a service, or "". */
export async function suggestUsername(db, userId, login) {
  const plain = login.replace(/ \([^)]*\)$/, "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  const base = plain.replace(/[^a-z0-9]+/g, "-").slice(0, MAX_USERNAME - 2).replace(/^-|-$/g, "");
  for (const name of [base, `${base}-2`, `${base}-3`, `${base}-4`, `${base}-5`]) {
    if ((await usernameRefusal(db, userId, name)) === null) return name;
  }
  return "";
}

/** The account that has this username now, or null. */
export const accountNamed = (db, username) =>
  db.prepare("SELECT id, username, avatar, created_at FROM users WHERE username = ? AND disabled_at IS NULL").bind(username).first();

/** When this account may change its username again, or null for now. */
export const nextChange = ({ username_changed_at: changed }, now = unixNow()) =>
  changed !== null && changed + CHANGE_SECONDS > now ? changed + CHANGE_SECONDS : null;

/**
 * Pick or change the username. Returns null, or why not: as `usernameRefusal`,
 * or "changed_recently". The first choice does not count as a change, so a
 * typing error can be put right at once.
 */
export async function setUsername(db, userId, username, now = unixNow()) {
  const refused = await usernameRefusal(db, userId, username);
  if (refused) return refused;
  const key = usernameKey(username);
  await db.batch([
    db
      .prepare(
        `UPDATE users SET username = ?2, username_changed_at = CASE WHEN username IS NULL THEN NULL ELSE ?4 END
         WHERE id = ?1 AND username IS NOT ?2 AND (username_changed_at IS NULL OR username_changed_at <= ?4 - ${CHANGE_SECONDS})
           AND NOT EXISTS (SELECT 1 FROM usernames WHERE collision_key = ?3 AND user_id <> ?1)`,
      )
      .bind(userId, username, key, now),
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.username', NULL, ?3 WHERE changes() = 1")
      .bind(now, userId, username),
    db
      .prepare(
        `INSERT INTO usernames (collision_key, username, user_id, since) SELECT ?2, username, id, ?3 FROM users WHERE id = ?1 AND username = ?4
         ON CONFLICT (collision_key) DO UPDATE SET username = excluded.username WHERE usernames.user_id = excluded.user_id`,
      )
      .bind(userId, key, now, username),
  ]);
  const user = await db.prepare("SELECT username FROM users WHERE id = ?").bind(userId).first();
  if (user.username === username) return null;
  // Somebody else took it since the check above, or it is too soon.
  return (await usernameRefusal(db, userId, username)) ?? "changed_recently";
}
