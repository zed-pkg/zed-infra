/**
 * The feed of new releases, and the questions and comments on each.
 *
 * Anybody can read them, and whoever has an account with a username can write.
 * A comment has replies and those have replies, and there it ends.
 *
 * Strangers write these, so they are plain text, an account can write only so
 * many, and the people who run the org can remove them. An org can also switch
 * them off (`show_comments` in org-privacy.js). Then nobody reads them either.
 */

import { isOtherRegistryName } from "./native-registry-catalog.js";
import { canManage } from "./org-members.js";
import { hasPage, packagesFindable } from "./org-privacy.js";
import { memberRole, unixNow } from "./registry-db.js";

export const RELEASES_PER_PAGE = 50;
/** How often a reply can be answered: a comment, a reply, and a reply to that. */
export const MAX_DEPTH = 2;
export const MAX_COMMENT_LENGTH = 2000;
/** For one account, as `[how many, in how many seconds]`. */
export const COMMENT_LIMITS = [[10, 3600], [50, 86400]];
/** On one release, without those that were removed. All of them are on one page. */
export const MAX_COMMENTS = 500;

const INSTALLABLE = "v.yanked = 0 AND v.removed_at IS NULL";
/** SQL: people can read and write comments on the packages of `org`. */
const commentsOn = (org) => `EXISTS (SELECT 1 FROM orgs talks WHERE talks.slug = ${org} AND talks.show_comments = 1)`;

/** The text as we keep it, or null. Characters that turn the direction of text could make it pass for other text. */
export function parseComment(typed) {
  const body = String(typed ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u202a-\u202e\u2066-\u2069]|(?![\n\t])\p{Cc}/gu, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Something has to be visible.
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(body) && [...body].length <= MAX_COMMENT_LENGTH ? body : null;
}

/**
 * New releases of packages that can be found, the newest first. `before` is
 * the `next` of the page before, so a release that arrives meanwhile moves
 * nothing.
 */
export async function latestReleases(db, before = null) {
  // CROSS JOIN keeps the order of the tables, so this reads only the newest rows.
  const { results } = await db
    .prepare(
      `SELECT v.rowid AS seq, v.org, v.name, v.version, v.received_at, p.description,
         iif(${commentsOn("v.org")}, (SELECT count(*) FROM release_comments c
           WHERE c.org = v.org AND c.name = v.name AND c.version = v.version AND c.removed_at IS NULL), NULL) AS comments
       FROM versions v CROSS JOIN packages p
       WHERE p.org = v.org AND p.name = v.name AND (?1 IS NULL OR v.rowid < ?1) AND ${INSTALLABLE} AND ${packagesFindable("v.org")} ORDER BY v.rowid DESC LIMIT ?2`,
    )
    .bind(before, RELEASES_PER_PAGE + 1)
    .all();
  const items = results.slice(0, RELEASES_PER_PAGE);
  return { items: items.filter(({ org }) => !isOtherRegistryName(org)), next: results.length > RELEASES_PER_PAGE ? items.at(-1).seq : null };
}

/** One release that can be installed, or null. Like a package, it is there for whoever knows its name. */
export async function releaseOf(db, org, name, version) {
  if (isOtherRegistryName(org)) return null;
  const row = await db
    .prepare(
      `SELECT v.version, v.size, v.received_at, p.description, p.repo_url, o.show_comments, ${hasPage()} AS org_page
       FROM versions v JOIN packages p ON p.org = v.org AND p.name = v.name JOIN orgs o ON o.slug = v.org
       WHERE v.org = ? AND v.name = ? AND v.version = ? AND ${INSTALLABLE}`,
    )
    .bind(org, name, version)
    .first();
  return row && { ...row, show_comments: row.show_comments === 1 };
}

/** SQL: this person belongs to the org of comment `c`. */
const belongs = (user) => `EXISTS (SELECT 1 FROM org_members m WHERE m.org = c.org AND m.user_id = ${user})`;

/**
 * The comments on a release as a tree, the oldest first. One that was removed
 * stays as an empty place while it has replies. Nothing says who removed it.
 */
export async function commentsOf(db, org, name, version) {
  const { results } = await db
    .prepare(
      `SELECT c.seq, c.id, c.parent, c.depth, c.user_id, c.body, c.created_at, u.username, u.avatar,
         c.as_member = 1 AND ${belongs("c.user_id")} AS member, c.removed_at IS NOT NULL OR u.disabled_at IS NOT NULL AS gone
       FROM release_comments c JOIN users u ON u.id = c.user_id
       WHERE c.org = ?1 AND c.name = ?2 AND c.version = ?3 AND ${commentsOn("c.org")} ORDER BY c.seq`,
    )
    .bind(org, name, version)
    .all();
  const bySeq = new Map();
  const top = [];
  for (const { seq, parent, gone, member, ...row } of results) {
    const hidden = { id: row.id, depth: row.depth, created_at: row.created_at, gone: true };
    const comment = { ...(gone ? hidden : { ...row, member: member === 1, gone: false }), replies: [] };
    bySeq.set(seq, comment);
    (parent === null ? top : bySeq.get(parent).replies).push(comment);
  }
  const kept = (list) => list.map((one) => ({ ...one, replies: kept(one.replies) })).filter((one) => !one.gone || one.replies.length > 0);
  return kept(top);
}

/** Write a comment, or a reply to the one with the id `to`. Returns `{ id }` or `{ error }`. */
export async function addComment(db, userId, { org, name, version }, { body: typed, to = null, asMember = false }, now = unixNow()) {
  const body = parseComment(typed);
  if (!body) return { error: "invalid_comment" };
  const id = crypto.randomUUID();
  const limits = COMMENT_LIMITS.map(([most, seconds]) => `(SELECT count(*) FROM release_comments WHERE user_id = ?5 AND created_at > ?8 - ${seconds}) < ${most}`);
  // Everything is checked by the statement that writes. The reads after it only say why not.
  const { meta } = await db
    .prepare(
      `INSERT INTO release_comments (id, org, name, version, parent, depth, user_id, as_member, body, created_at)
       SELECT ?1, v.org, v.name, v.version, c.seq, coalesce(c.depth + 1, 0), ?5, ?7, ?6, ?8
       FROM versions v LEFT JOIN release_comments c
         ON c.id = ?9 AND c.org = v.org AND c.name = v.name AND c.version = v.version AND c.removed_at IS NULL AND c.depth < ${MAX_DEPTH}
       WHERE v.org = ?2 AND v.name = ?3 AND v.version = ?4 AND ${INSTALLABLE} AND ${commentsOn("v.org")}
         AND (?9 IS NULL OR c.seq IS NOT NULL)
         AND EXISTS (SELECT 1 FROM users WHERE id = ?5 AND username IS NOT NULL AND disabled_at IS NULL)
         AND (?7 = 0 OR EXISTS (SELECT 1 FROM org_members WHERE org = ?2 AND user_id = ?5))
         AND (SELECT count(*) FROM release_comments WHERE org = ?2 AND name = ?3 AND version = ?4 AND removed_at IS NULL) < ${MAX_COMMENTS}
         AND ${limits.join(" AND ")}`,
    )
    .bind(id, org, name, version, userId, body, Number(asMember), now, to)
    .run();
  if (meta.changes === 1) return { id };
  return { error: await whyNot(db, userId, { org, name, version }, { to, asMember }, now) };
}

async function whyNot(db, userId, { org, name, version }, { to, asMember }, now) {
  const release = await releaseOf(db, org, name, version);
  if (!release) return "no_such_release";
  if (!release.show_comments) return "comments_off";
  const person = await db.prepare("SELECT username FROM users WHERE id = ? AND disabled_at IS NULL").bind(userId).first();
  if (!person?.username) return "no_username";
  if (asMember && (await memberRole(db, userId, org)) === null) return "not_a_member";
  if (to !== null) {
    const parent = await db
      .prepare("SELECT depth FROM release_comments WHERE id = ? AND org = ? AND name = ? AND version = ? AND removed_at IS NULL")
      .bind(to, org, name, version)
      .first();
    if (!parent) return "no_such_comment";
    if (parent.depth >= MAX_DEPTH) return "too_deep";
  }
  const written = await db.prepare("SELECT count(*) AS n FROM release_comments WHERE org = ? AND name = ? AND version = ? AND removed_at IS NULL").bind(org, name, version).first();
  return written.n >= MAX_COMMENTS ? "release_full" : "too_many_comments";
}

/** Whether somebody with this role in the org may remove the comments of others: its owners and admins. */
export const canModerate = (role) => canManage(role, "member");

/**
 * The author, or an owner or admin of the org, or an operator removes a
 * comment, and its text is gone. Returns the release that it was on, or null.
 */
export async function removeComment(db, userId, id, { operator = false } = {}, now = unixNow()) {
  const may = `(c.user_id = ?2 OR ?4 = 1 OR EXISTS (SELECT 1 FROM org_members m WHERE m.org = c.org AND m.user_id = ?2 AND m.role IN ('owner', 'admin')))`;
  const found = await db.prepare("SELECT org, name, version, user_id FROM release_comments WHERE id = ?").bind(id).first();
  if (!found) return null;
  const [removed] = await db.batch([
    db
      .prepare(`UPDATE release_comments AS c SET body = '', removed_at = ?3, removed_by = ?2 WHERE c.id = ?1 AND c.removed_at IS NULL AND ${may}`)
      .bind(id, userId, now, Number(operator)),
    // What people do with their own words is nobody's business.
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'comment.remove', ?3, ?4 WHERE changes() = 1 AND ?5 <> ?2")
      .bind(now, userId, found.org, `${found.name}@${found.version}`, found.user_id),
  ]);
  return removed.meta.changes === 1 ? found : null;
}

/** The last comments of other people on the packages of an org, for its members. */
export async function newestComments(db, userId, org, limit = 5) {
  const { results } = await db
    .prepare(
      `SELECT c.id, c.name, c.version, c.created_at, c.body, u.username FROM release_comments c JOIN users u ON u.id = c.user_id
       JOIN versions v ON v.org = c.org AND v.name = c.name AND v.version = c.version
       WHERE c.org = ?1 AND c.removed_at IS NULL AND u.disabled_at IS NULL AND ${INSTALLABLE} AND ${commentsOn("c.org")}
         AND ${belongs("?2")} AND NOT ${belongs("c.user_id")} ORDER BY c.seq DESC LIMIT ?3`,
    )
    .bind(org, userId, limit)
    .all();
  return results;
}

/** Why a comment was refused, for a page. */
export const COMMENT_REFUSALS = {
  invalid_comment: [422, `Write something, in up to ${MAX_COMMENT_LENGTH} characters.`],
  no_such_release: [404, "There is no such release, or it was withdrawn."],
  comments_off: [403, "This organization has switched comments off."],
  no_username: [409, "Pick a username first. It is shown next to what you write."],
  not_a_member: [403, "You do not belong to this organization."],
  no_such_comment: [404, "The comment that you answer is not there any more."],
  too_deep: [422, "Nobody can answer this one. Answer the comment above it."],
  release_full: [409, "This release has as many comments as it can have."],
  too_many_comments: [429, `You can write ${COMMENT_LIMITS[0][0]} comments an hour, and ${COMMENT_LIMITS[1][0]} a day. Try again later.`],
};
