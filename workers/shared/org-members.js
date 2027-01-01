/**
 * Who belongs to an org, and as what. An org can have any number of each:
 *
 * - **member:** publishes packages and versions, and withdraws versions.
 * - **admin:** also invites and removes members.
 * - **owner:** also invites and removes admins, changes roles, moves packages
 *   and hands the org on. Whoever claims an org is its owner.
 *
 * Nobody is added without agreeing. An invitation goes to an email address, and
 * only an account with that address can accept it, so a forwarded message or a
 * guessed link lets nobody in. It makes a member or an admin. To be an owner
 * takes a second step by an owner, when it is known which account it is.
 *
 * An org always keeps an owner whose account works. As in org-transfers.js, the
 * statement that changes something checks everything again, and the reads only
 * say why something is refused.
 */

import { hasEmailSql, parseEmail } from "./account-emails.js";
import { MAX_ORGS_PER_USER, orgsHeldBy, unixNow } from "./registry-db.js";

const DAY = 86400;
export const INVITE_SECONDS = 7 * DAY;
/** Invitations a day: by one person, to one address, and in all. Each is a message that may bother somebody. */
export const INVITE_LIMITS = { person: 20, address: 5, all: 200 };
export const ROLES = ["owner", "admin", "member"];
export const INVITE_ROLES = ["member", "admin"];
/** SQL to sort by. */
export const ROLE_ORDER = "CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END";

const roleIs = (user, org, role) =>
  `EXISTS (SELECT 1 FROM org_members a JOIN users au ON au.id = a.user_id
    WHERE a.org = ${org} AND a.user_id = ${user} AND a.role = '${role}' AND au.disabled_at IS NULL)`;
/** SQL: `user` may invite or remove somebody with this role. The arguments are SQL. */
const mayManage = (user, org, role) => `(${roleIs(user, org, "owner")} OR (${role} = 'member' AND ${roleIs(user, org, "admin")}))`;
/** SQL: the org has an owner besides `user`, who can still sign in. */
const otherOwner = (org, user) =>
  `EXISTS (SELECT 1 FROM org_members o JOIN users ou ON ou.id = o.user_id
    WHERE o.org = ${org} AND o.role = 'owner' AND o.user_id <> ${user} AND ou.disabled_at IS NULL)`;

/** The same rules in words, for pages and refusals. `role` is that of the person who acts. */
export const canManage = (role, target) => role === "owner" || (role === "admin" && target === "member");

const roleOf = async (db, userId, org) =>
  (await db
    .prepare("SELECT m.role FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org = ? AND m.user_id = ? AND u.disabled_at IS NULL")
    .bind(org, userId)
    .first())?.role ?? null;

/** Writes to the log when the statement before it in the batch changed something. */
const logged = (db, now, actor, action, org, subject) =>
  db
    .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() = 1")
    .bind(now, actor, action, org, subject);

/** SQL: `i` is an invitation that can be accepted. It counts only while whoever made it could make it again. */
const isOpen = (now) => `i.ended_at IS NULL AND i.expires_at > ${now}
  AND EXISTS (SELECT 1 FROM orgs WHERE slug = i.org AND id = i.org_id) AND ${mayManage("i.invited_by", "i.org", "i.role")}`;
const isFor = (user) => hasEmailSql(user, "i.email");

/** Returns `{ id, email, role }` or `{ error }`. The address is not in the log, which nobody can delete from. */
export async function invite(db, userId, org, { email: typed, role = "member" }, now = unixNow()) {
  const email = parseEmail(typed);
  if (!INVITE_ROLES.includes(role)) return { error: "invalid_role" };
  const own = await roleOf(db, userId, org);
  if (own === null) return { error: "not_an_org_member" };
  if (!canManage(own, role)) return { error: "role_too_low" };
  if (!email) return { error: "invalid_email" };
  const id = crypto.randomUUID();
  const [, , added] = await db.batch([
    db.prepare("DELETE FROM org_invites WHERE expires_at <= ?").bind(now),
    // One that nobody can accept any more must not stand in the way.
    db.prepare(`UPDATE org_invites AS i SET ended_at = ?1 WHERE i.org = ?2 AND i.email = ?3 AND i.ended_at IS NULL AND NOT (${isOpen("?1")})`).bind(now, org, email),
    db
      .prepare(
        `INSERT INTO org_invites (id, org, org_id, email, role, invited_by, created_at, expires_at)
         SELECT ?1, slug, id, ?3, ?4, ?5, ?6, ?7 FROM orgs
         WHERE slug = ?2 AND ${mayManage("?5", "?2", "?4")}
           AND (SELECT count(*) FROM org_invites WHERE invited_by = ?5 AND created_at > ?8) < ?9
           AND (SELECT count(*) FROM org_invites WHERE email = ?3 AND created_at > ?8) < ?10
           AND (SELECT count(*) FROM org_invites WHERE created_at > ?8) < ?11
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, org, email, role, userId, now, now + INVITE_SECONDS, now - DAY, INVITE_LIMITS.person, INVITE_LIMITS.address, INVITE_LIMITS.all),
    logged(db, now, userId, "member.invite", org, role),
  ]);
  if (added.meta.changes === 1) return { id, email, role };
  const open = await db.prepare("SELECT 1 FROM org_invites WHERE org = ? AND email = ? AND ended_at IS NULL").bind(org, email).first();
  return { error: open ? "already_invited" : "too_many_invites" };
}

/** Open invitations to the addresses of this account, for a notice on every page. */
export async function invitesTo(db, userId, now = unixNow()) {
  const { results } = await db
    .prepare(
      `SELECT i.id, i.org, i.role FROM org_invites i WHERE ${isOpen("?2")} AND ${isFor("?1")}
         AND NOT EXISTS (SELECT 1 FROM org_members WHERE org = i.org AND user_id = ?1) ORDER BY i.created_at DESC LIMIT 3`,
    )
    .bind(userId, now)
    .all();
  return results;
}

/** One open invitation as its receiver sees it, or null for anybody else. */
export async function inviteTo(db, userId, id, now = unixNow()) {
  return db
    .prepare(
      `SELECT i.id, i.org, i.role, i.email, i.expires_at, coalesce(u.username, u.login) AS from_login,
         o.verified_by IS NOT NULL AS verified, (SELECT role FROM org_members WHERE org = i.org AND user_id = ?1) AS own_role
       FROM org_invites i JOIN users u ON u.id = i.invited_by JOIN orgs o ON o.slug = i.org
       WHERE i.id = ?3 AND ${isOpen("?2")} AND ${isFor("?1")}`,
    )
    .bind(userId, now, id)
    .first();
}

/** Returns `{ org }` or `{ error }`. */
export async function acceptInvite(db, userId, id, now = unixNow()) {
  const found = await inviteTo(db, userId, id, now);
  if (!found) return { error: "no_such_invite" };
  if (found.own_role !== null) return { error: "already_a_member" };
  const mine = `i.id = ?3 AND ${isOpen("?2")} AND ${isFor("?1")}`;
  const [joined] = await db.batch([
    db
      .prepare(
        `INSERT INTO org_members (org, user_id, role) SELECT i.org, u.id, i.role FROM org_invites i JOIN users u ON u.id = ?1
         WHERE u.disabled_at IS NULL AND ${mine} ON CONFLICT DO NOTHING`,
      )
      .bind(userId, now, id),
    logged(db, now, userId, "member.join", found.org, found.role),
    db
      .prepare("UPDATE org_invites SET ended_at = ?2 WHERE id = ?3 AND ended_at IS NULL AND EXISTS (SELECT 1 FROM org_members WHERE org = org_invites.org AND user_id = ?1)")
      .bind(userId, now, id),
  ]);
  return joined.meta.changes === 1 ? { org: found.org } : { error: "no_such_invite" };
}

/** The receiver declines. False when there is nothing to decline. */
export async function declineInvite(db, userId, id, now = unixNow()) {
  const found = await inviteTo(db, userId, id, now);
  if (!found) return false;
  const [ended] = await db.batch([
    db.prepare(`UPDATE org_invites AS i SET ended_at = ?2 WHERE i.id = ?3 AND i.ended_at IS NULL AND ${isFor("?1")}`).bind(userId, now, id),
    logged(db, now, userId, "member.decline", found.org, found.role),
  ]);
  return ended.meta.changes === 1;
}

/** Somebody who could make it takes it back. Returns null or why not. */
export async function cancelInvite(db, userId, org, id, now = unixNow()) {
  const found = await db.prepare("SELECT role FROM org_invites WHERE id = ? AND org = ? AND ended_at IS NULL").bind(id, org).first();
  if (!found) return "no_such_invite";
  const [ended] = await db.batch([
    db
      .prepare(`UPDATE org_invites AS i SET ended_at = ?2 WHERE i.id = ?3 AND i.org = ?4 AND i.ended_at IS NULL AND ${mayManage("?1", "i.org", "i.role")}`)
      .bind(userId, now, id, org),
    logged(db, now, userId, "member.uninvite", org, found.role),
  ]);
  return ended.meta.changes === 1 ? null : "role_too_low";
}

/** Everybody in the org, and for those who can invite also the open invitations. Null for somebody who is not in it. */
export async function membersOf(db, userId, org, now = unixNow()) {
  const role = await roleOf(db, userId, org);
  if (role === null) return null;
  const [members, invites] = await db.batch([
    db
      .prepare(
        `SELECT m.user_id AS id, u.username, coalesce(u.username, u.login) AS login, m.role FROM org_members m JOIN users u ON u.id = m.user_id
         WHERE m.org = ? ORDER BY ${ROLE_ORDER}, 3`,
      )
      .bind(org),
    db.prepare(`SELECT i.id, i.email, i.role, i.expires_at FROM org_invites i WHERE i.org = ?1 AND ${isOpen("?2")} ORDER BY i.created_at`).bind(org, now),
  ]);
  return { role, members: members.results, invites: role === "member" ? [] : invites.results };
}

/** `{ id, role }` of somebody in this org by their username, or null. An account from before usernames has to get one first. */
export const memberNamed = (db, org, username) =>
  db.prepare("SELECT u.id, m.role FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org = ? AND u.username = ?").bind(org, username).first();

const memberIn = (db, org, id) =>
  db
    .prepare(
      `SELECT m.role, coalesce(u.username, u.login) AS login, ${otherOwner("m.org", "m.user_id")} AS replaceable
       FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org = ? AND m.user_id = ?`,
    )
    .bind(org, id)
    .first();

/** An owner gives somebody in the org another role. Returns null or why not. */
export async function changeRole(db, userId, org, targetId, role, now = unixNow()) {
  if (!ROLES.includes(role)) return "invalid_role";
  const own = await roleOf(db, userId, org);
  if (own === null) return "not_an_org_member";
  if (own !== "owner") return "role_too_low";
  const target = await memberIn(db, org, targetId);
  if (!target) return "no_such_member";
  if (target.role === role) return null;
  const [changed] = await db.batch([
    db
      .prepare(
        `UPDATE org_members SET role = ?4 WHERE org = ?1 AND user_id = ?2 AND role <> ?4 AND ${roleIs("?3", "?1", "owner")}
           AND (role <> 'owner' OR ${otherOwner("?1", "?2")})
           AND (?4 <> 'owner' OR (${orgsHeldBy("?2")} < ?5 AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND disabled_at IS NULL)))`,
      )
      .bind(org, targetId, userId, role, MAX_ORGS_PER_USER),
    logged(db, now, userId, "member.role", org, `${target.login}: ${role}`),
  ]);
  if (changed.meta.changes === 1) return null;
  return target.role === "owner" ? "last_owner" : "too_many_orgs";
}

/** Take somebody out, or leave. Their tokens for this org stop too, so that they do not work again after another invitation. Returns null or why not. */
export async function removeMember(db, userId, org, targetId, now = unixNow()) {
  const leaving = userId === targetId;
  const own = await roleOf(db, userId, org);
  if (own === null) return "not_an_org_member";
  const target = await memberIn(db, org, targetId);
  if (!target) return "no_such_member";
  if (!leaving && !canManage(own, target.role)) return "role_too_low";
  const [removed] = await db.batch([
    db
      .prepare(
        `DELETE FROM org_members WHERE org = ?1 AND user_id = ?2 AND (?2 = ?3 OR ${mayManage("?3", "?1", "org_members.role")})
           AND (role <> 'owner' OR ${otherOwner("?1", "?2")})`,
      )
      .bind(org, targetId, userId),
    logged(db, now, userId, leaving ? "member.leave" : "member.remove", org, leaving ? target.role : target.login),
    db
      .prepare(
        `UPDATE tokens SET revoked_at = ?3 WHERE org = ?1 AND user_id = ?2 AND revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM org_members WHERE org = ?1 AND user_id = ?2)`,
      )
      .bind(org, targetId, now),
  ]);
  if (removed.meta.changes === 1) return null;
  return target.role === "owner" ? "last_owner" : "role_too_low";
}

/** Why something was refused, for a page or a program. */
export const MEMBER_REFUSALS = {
  not_an_org_member: [403, "You do not belong to this organization."],
  role_too_low: [403, "Your role in this organization does not allow this. Owners can do everything, and admins can invite and remove members."],
  invalid_role: [422, "An invitation is for a member or an admin. Later an owner can make somebody an owner."],
  invalid_email: [422, "That is not an email address that we can write to."],
  already_invited: [409, "There is an open invitation to this address already."],
  too_many_invites: [429, "Enough invitations were sent today. Try again tomorrow."],
  no_such_invite: [404, "This invitation has ended, or it was sent to an address that your account does not have."],
  already_a_member: [409, "You belong to this organization already."],
  no_such_member: [404, "Nobody in this organization has that name."],
  last_owner: [409, "An organization needs an owner. Make somebody else an owner first."],
  too_many_orgs: [409, "This person already owns as many organizations as one person may, or their account is disabled."],
};
