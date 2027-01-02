/**
 * How to reach an org, and what people outside it see.
 *
 * Each thing that can be seen is a box of its own. The levels are only names
 * for usual choices, so they are not stored. What is hidden is left out by the
 * SQL here, so no page gets to see it by mistake.
 *
 * This hides, and does not lock: whoever knows the full name of a package can
 * still install it, and `/v1/changes` lists every version for those who keep
 * copies.
 *
 * `registry-db.js` needs this file and this file needs that one, so nothing
 * here may be used while the modules load.
 */

import { hasEmailSql, parseEmail } from "./account-emails.js";
import { memberRole, unixNow } from "./registry-db.js";

/** Each is a column of `orgs`. */
export const SEEN = ["find_org", "find_packages", "show_packages", "show_email", "show_links", "show_comments"];

/** From the most open to the most closed, with what each lets people see. */
export const LEVELS = {
  public: SEEN,
  unlisted: ["show_packages", "show_email", "show_links", "show_comments"],
  semi_private: ["find_org", "show_email", "show_links"],
  private: ["find_org", "find_packages", "show_packages"],
  super_private: [],
};

/** The level with exactly these boxes, or "custom". */
export function levelOf(seen) {
  const same = ([, boxes]) => SEEN.every((one) => boxes.includes(one) === seen.includes(one));
  return Object.entries(LEVELS).find(same)?.[0] ?? "custom";
}

const MAX_LINKS = 5;
const MAX_LINK_LENGTH = 200;
export const LINK_LIMITS = { count: MAX_LINKS, length: MAX_LINK_LENGTH };

/** The links as we keep them, or null when one is no address of a public website. */
export function parseLinks(typed) {
  const links = new Set();
  for (const text of typed.map((one) => String(one).trim()).filter(Boolean)) {
    const url = URL.canParse(text) ? new URL(text) : null;
    if (url?.protocol !== "https:" || url.username || url.password || !url.hostname.includes(".") || url.href.length > MAX_LINK_LENGTH) return null;
    links.add(url.href);
  }
  return links.size <= MAX_LINKS ? [...links] : null;
}

/** SQL: packages of `org` may be found in lists and searches. The argument is SQL. */
export function packagesFindable(org) {
  return `EXISTS (SELECT 1 FROM orgs seen WHERE seen.slug = ${org} AND seen.find_packages = 1)`;
}

/** SQL: org `o` has a page for people outside it. Otherwise it looks like a name that does not exist. */
export function hasPage() {
  // Comments are on the pages of releases, so they alone give the org no page.
  return `(${SEEN.filter((one) => one !== "show_comments").map((one) => `o.${one}`).join(" + ")} > 0)`;
}

/**
 * SQL: the contact address of org `o`, while somebody in the org has it. So it
 * is gone when that person leaves, or takes the address off their account.
 */
export function contactEmail() {
  return `iif(EXISTS (SELECT 1 FROM org_members cm WHERE cm.org = o.slug AND ${hasEmailSql("cm.user_id", "o.contact_email")}), o.contact_email, NULL)`;
}

/** SQL for the columns that `contactIn` reads, with only what this visitor may see of org `o`. */
export function publicContact(signedIn) {
  const open = signedIn ? "1 = 1" : "o.contact_signed_in = 0";
  return `iif(o.show_email = 1 AND ${open}, ${contactEmail()}, NULL) AS contact_email,
    iif(o.show_links = 1 AND ${open}, o.contact_links, '[]') AS contact_links,
    NOT (${open}) AND o.show_email + o.show_links > 0 AS contact_waits`;
}

/** `{ email, links, waits }`. `waits` is true when it takes a sign-in to see them. */
export const contactIn = ({ contact_email: email, contact_links: links, contact_waits: waits = 0 }) => ({ email, links: JSON.parse(links), waits: waits === 1 });

/** What an owner can change, or null for anybody else. */
export async function settingsOf(db, userId, org) {
  if ((await memberRole(db, userId, org)) !== "owner") return null;
  const row = await db
    .prepare(`SELECT ${contactEmail()} AS contact_email, o.contact_links, o.contact_signed_in, ${SEEN.map((one) => `o.${one}`).join(", ")} FROM orgs o WHERE o.slug = ?`)
    .bind(org)
    .first();
  return row && { ...contactIn(row), seen: SEEN.filter((one) => row[one] === 1), signedIn: row.contact_signed_in === 1 };
}

const isOwner = `EXISTS (SELECT 1 FROM org_members m JOIN users u ON u.id = m.user_id
  WHERE m.org = o.slug AND m.user_id = ?2 AND m.role = 'owner' AND u.disabled_at IS NULL)`;

/**
 * An owner saves all of it. The address must be one that their account has
 * proved, or the one that is there already, so nobody can name a stranger's.
 * Returns null or why not. The address is not in the log, which nobody can
 * delete from.
 */
export async function saveSettings(db, userId, org, { email: typed, links: typedLinks, seen, signedIn }, now = unixNow()) {
  const email = parseEmail(typed);
  const links = parseLinks(typedLinks);
  if (!email) return "no_contact_email";
  if (!links) return "invalid_links";
  const [saved] = await db.batch([
    db
      .prepare(
        `UPDATE orgs AS o SET contact_email = ?3, contact_links = ?4, contact_signed_in = ?5,
           ${SEEN.map((one, index) => `${one} = ?${index + 6}`).join(", ")}
         WHERE o.slug = ?1 AND ${isOwner} AND (${hasEmailSql("?2", "?3")} OR ${contactEmail()} = ?3)`,
      )
      .bind(org, userId, email, JSON.stringify(links), Number(signedIn), ...SEEN.map((one) => Number(seen.includes(one)))),
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'org.settings', ?3, ?4 WHERE changes() = 1")
      .bind(now, userId, org, levelOf(seen)),
  ]);
  if (saved.meta.changes === 1) return null;
  return (await memberRole(db, userId, org)) === "owner" ? "no_contact_email" : "not_an_owner";
}

/** The first contact of an org that was just claimed. It never replaces one. */
export async function setFirstContact(db, userId, org, email) {
  await db
    .prepare(`UPDATE orgs AS o SET contact_email = ?3 WHERE o.slug = ?1 AND o.contact_email IS NULL AND ${isOwner} AND ${hasEmailSql("?2", "?3")}`)
    .bind(org, userId, email)
    .run();
}
