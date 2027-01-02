/**
 * Moving a package to another name, in the same org or in another one.
 *
 * A package's name starts with its org and is written in every archive, so its
 * versions cannot go along. They stay installable under the old name, which
 * takes no new ones and points to the new name. Nobody gets code from a new
 * owner without writing the new name into their project.
 *
 * Somebody who owns both orgs moves a package at once. Otherwise an owner of
 * the other org has five days to approve, and then either side can still stop
 * it for a week, because a thief with a stolen account could otherwise send
 * people to a package of their own. The old org can always open its name again.
 * The week does not cover a thief who claims a new org with that account and so
 * owns both. They gain little by it, because they can publish under the old name too.
 *
 * As in org-transfers.js, each step is one `db.batch`, which D1 runs as one
 * transaction, and its statements check everything again. What could finish a
 * move runs under the lock of the old org (org-lock.js), because publishing
 * also writes files. The new org needs no lock: everything there is in D1.
 */

import { APPROVE_SECONDS, MAX_DAILY_STARTS, WAIT_SECONDS } from "./org-transfers.js";
import { packageName } from "./package-segment.js";
import { MOVE_READY, unixNow } from "./registry-db.js";

const DAY = 86400;
const MAX_OFFER_NOTICES = 3;

const isOwner = (user, org) =>
  `EXISTS (SELECT 1 FROM org_members om JOIN users ou ON ou.id = om.user_id
    WHERE om.org = ${org} AND om.user_id = ${user} AND om.role = 'owner' AND ou.disabled_at IS NULL)`;
/** SQL for `collisionKey`. */
const key = (name) => `replace(${name}, '_', '-')`;
/** A package that is at the new name already has to be spelled the same, and must not have moved itself. So no moves form a circle. */
const isFree = (org, name) =>
  `NOT EXISTS (SELECT 1 FROM packages q WHERE q.org = ${org} AND q.collision_key = ${key(name)} AND (q.name <> ${name} OR q.moved_to_org IS NOT NULL))`;
const HAS_NOT_MOVED = "EXISTS (SELECT 1 FROM packages p WHERE p.org = m.org AND p.name = m.name AND p.moved_to_org IS NULL)";
/** `m` is the move. */
const POSSIBLE = `${isOwner("m.started_by", "m.org")} AND ${HAS_NOT_MOVED} AND ${isFree("m.to_org", "m.to_name")}
  AND EXISTS (SELECT 1 FROM orgs WHERE slug = m.org AND id = m.org_id)
  AND EXISTS (SELECT 1 FROM orgs WHERE slug = m.to_org AND id = m.to_org_id)`;

/** Write `action` to the log of the old org for each move that `where` finds. `actor` is SQL. */
function log(db, now, action, actor, where, ...values) {
  return db
    .prepare(
      `INSERT INTO audit_log (at, actor, action, org, subject)
       SELECT ?1, ${actor}, ${action}, m.org, m.name || ' to ' || m.to_org || '/' || m.to_name FROM package_moves m WHERE ${where}`,
    )
    .bind(now, ...values);
}

/** Close requests that nobody answered in time. */
function expire(db, now) {
  const late = "m.ended_at IS NULL AND m.approved_at IS NULL AND m.expires_at <= ?1";
  return [
    log(db, now, "'package.move.expired'", "m.started_by", late),
    db.prepare(`UPDATE package_moves AS m SET ended_at = m.expires_at, outcome = 'expired' WHERE ${late}`).bind(now),
  ];
}

/** Returns `{ id }` or `{ error }`. It is done at once if this person owns the new org too. The caller holds the old org's lock. */
export async function startMove(db, userId, from, to, now = unixNow()) {
  if (from.org === to.org && from.name === to.name) return { error: "same_name" };
  await db.batch(expire(db, now));
  const coordinates = [from.org, from.name, to.org, to.name];
  const found = await db
    .prepare(
      `SELECT ${isOwner("?5", "?1")} AS owner, p.moved_to_org,
         EXISTS (SELECT 1 FROM versions WHERE org = ?1 AND name = ?2) AS published,
         EXISTS (SELECT 1 FROM package_moves WHERE org = ?1 AND name = ?2 AND ended_at IS NULL) AS open,
         EXISTS (SELECT 1 FROM org_members WHERE org = ?3 AND role = 'owner') AS held, ${isFree("?3", "?4")} AS free
       FROM packages p WHERE p.org = ?1 AND p.name = ?2`,
    )
    .bind(...coordinates, userId)
    .first();
  if (!found?.owner) return { error: "not_an_owner" };
  if (found.moved_to_org !== null) return { error: "already_moved" };
  // Without versions nobody uses the old name, so there is nothing to point from.
  if (!found.published) return { error: "nothing_published" };
  if (found.open) return { error: "move_open" };
  if (!found.held) return { error: "no_such_org" };
  if (!found.free) return { error: "name_not_free" };
  const id = crypto.randomUUID();
  const both = isOwner("?5", "?3");
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO package_moves (id, org, name, to_org, to_name, org_id, to_org_id, started_by, started_at, expires_at, approved_by, approved_at, finish_at)
         SELECT ?6, ?1, ?2, ?3, ?4, old.id, new.id, ?5, ?7, ?8, iif(${both}, ?5, NULL), iif(${both}, ?7, NULL), iif(${both}, ?7, NULL)
         FROM orgs old JOIN orgs new ON new.slug = ?3
         WHERE old.slug = ?1 AND ${isOwner("?5", "?1")}
           AND (SELECT count(*) FROM package_moves WHERE started_by = ?5 AND started_at > ?9) < ?10
         ON CONFLICT DO NOTHING`,
      )
      .bind(...coordinates, userId, id, now, now + APPROVE_SECONDS, now - DAY, MAX_DAILY_STARTS),
    log(db, now, "'package.move.start'", "m.started_by", "m.id = ?2 AND m.approved_at IS NULL", id),
  ]);
  if (inserted.meta.changes !== 1) return { error: "too_many_moves" };
  await finish(db, id, now);
  return { id };
}

/** An owner of the new org agrees. */
export async function approveMove(db, userId, id, now = unixNow()) {
  const waiting = `m.id = ?2 AND m.ended_at IS NULL AND m.approved_at IS NULL AND m.expires_at > ?1 AND ${isOwner("?3", "m.to_org")}`;
  const [, updated] = await db.batch([
    log(db, now, "'package.move.approve'", "?3", `${waiting} AND ${POSSIBLE}`, id, userId),
    db
      .prepare(`UPDATE package_moves AS m SET approved_by = ?3, approved_at = ?1, finish_at = ?4 WHERE ${waiting} AND ${POSSIBLE}`)
      .bind(now, id, userId, now + WAIT_SECONDS),
  ]);
  if (updated.meta.changes === 1) return { id };
  const open = await db.prepare(`SELECT 1 FROM package_moves m WHERE ${waiting}`).bind(now, id, userId).first();
  return { error: open ? "no_longer_possible" : "no_such_move" };
}

/** An owner of either org can end a move until it is done. */
export async function endMove(db, userId, id, now = unixNow()) {
  const mine = `m.id = ?2 AND m.ended_at IS NULL AND (${isOwner("?3", "m.org")} OR ${isOwner("?3", "m.to_org")})`;
  const outcome = `CASE WHEN m.approved_at IS NOT NULL THEN 'stopped' WHEN ${isOwner("?3", "m.org")} THEN 'cancelled' ELSE 'declined' END`;
  const [, ended] = await db.batch([
    log(db, now, `'package.move.' || ${outcome}`, "?3", mine, id, userId),
    db.prepare(`UPDATE package_moves AS m SET outcome = ${outcome}, ended_at = ?1 WHERE ${mine}`).bind(now, id, userId),
  ]);
  return ended.meta.changes === 1;
}

/** Finish every move whose waiting time is over. Safe to repeat. `locked` is as for `finishTransfers`. */
export async function finishMoves(db, locked, now = unixNow()) {
  await db.batch(expire(db, now));
  const { results } = await db
    .prepare("SELECT id, org FROM package_moves WHERE ended_at IS NULL AND finish_at <= ? ORDER BY finish_at LIMIT 20")
    .bind(now)
    .all();
  let done = 0;
  for (const { id, org } of results) {
    try {
      if ((await locked(org, () => finish(db, id, now))) === true) done += 1;
    } catch (error) {
      // The next run tries again. The other moves and the transfers must not wait for this one.
      console.error("could not finish a move", id, error);
    }
  }
  return done;
}

/** True if it is done now. Does nothing to a move that is not due. */
async function finish(db, id, now) {
  // The first statement decides, and the last one ends the move. What is
  // between them acts only if it was decided here. The batch is one transaction.
  const decided = "m.id = ?1 AND m.outcome = 'done' AND m.ended_at IS NULL";
  const [moved] = await db.batch([
    db
      .prepare(
        `UPDATE package_moves AS m SET outcome = 'done'
         WHERE m.id = ?1 AND m.ended_at IS NULL AND m.finish_at <= ?2 AND ${isOwner("m.approved_by", "m.to_org")} AND ${POSSIBLE}`,
      )
      .bind(id, now),
    // `created_by` stays empty, so this does not count as a new package of anybody.
    db
      .prepare(
        `INSERT INTO packages (org, name, collision_key, description, repo_url, created_at, updated_at)
         SELECT m.to_org, m.to_name, ${key("m.to_name")}, p.description, p.repo_url, ?2, ?2
         FROM package_moves m JOIN packages p ON p.org = m.org AND p.name = m.name WHERE ${decided} ON CONFLICT DO NOTHING`,
      )
      .bind(id, now),
    db
      .prepare(
        `UPDATE packages AS p SET moved_to_org = m.to_org, moved_to_name = m.to_name
         FROM package_moves m WHERE ${decided} AND p.org = m.org AND p.name = m.name`,
      )
      .bind(id),
    log(db, now, "'package.move.done'", "m.approved_by", "m.id = ?2 AND m.outcome = 'done' AND m.ended_at IS NULL", id),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, org, subject)
         SELECT ?2, m.approved_by, 'package.move.received', m.to_org, m.to_name || ' from ' || m.org || '/' || m.name
         FROM package_moves m WHERE ${decided} AND m.to_org <> m.org`,
      )
      .bind(id, now),
    // Due, but no longer possible.
    log(db, now, "'package.move.void'", "m.started_by", "m.id = ?2 AND m.ended_at IS NULL AND m.outcome IS NULL AND m.finish_at <= ?1", id),
    db
      .prepare("UPDATE package_moves SET ended_at = ?2, outcome = coalesce(outcome, 'void') WHERE id = ?1 AND ended_at IS NULL AND finish_at <= ?2")
      .bind(id, now),
  ]);
  return moved.meta.changes === 1;
}

/** Let the old name take new versions again, and point nowhere. For its owners. */
export async function reopenPackage(db, userId, org, name, now = unixNow()) {
  const mine = `org = ?1 AND name = ?2 AND moved_to_org IS NOT NULL AND ${isOwner("?3", "?1")}`;
  const [, opened] = await db.batch([
    db
      .prepare(`INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?4, ?3, 'package.reopen', org, name FROM packages WHERE ${mine}`)
      .bind(org, name, userId, now),
    db.prepare(`UPDATE packages SET moved_to_org = NULL, moved_to_name = NULL WHERE ${mine}`).bind(org, name, userId),
  ]);
  return opened.meta.changes === 1;
}

/** `{ name, ready }` for a package that moved, or null. `name` is the full new name, and `ready` says whether a version can be installed there yet. */
export async function movedTo(db, org, name) {
  const row = await db
    .prepare(`SELECT p.moved_to_org, p.moved_to_name, ${MOVE_READY} AS ready FROM packages p WHERE p.org = ? AND p.name = ? AND p.moved_to_org IS NOT NULL`)
    .bind(org, name)
    .first();
  return row && { name: packageName(row.moved_to_org, row.moved_to_name), ready: row.ready === 1 };
}

/** Whether this person may move the package. */
export async function ownsPackage(db, userId, org, name) {
  const row = await db
    .prepare(`SELECT 1 FROM packages WHERE org = ?1 AND name = ?2 AND ${isOwner("?3", "?1")}`)
    .bind(org, name, userId)
    .first();
  return row !== null;
}

const DETAILS = `m.id, m.org, m.name, m.to_org, m.to_name, m.started_at, m.expires_at, m.approved_at, m.finish_at, m.ended_at, m.outcome,
  (SELECT coalesce(username, login) FROM users WHERE id = m.started_by) AS from_login,
  ${isOwner("?1", "m.org")} AS giving, ${isOwner("?1", "m.to_org")} AS receiving, (${POSSIBLE}) AS possible`;
const present = (row) => ({ ...row, giving: row.giving === 1, receiving: row.receiving === 1, possible: row.possible === 1 });

/** One move, or null unless this person owns one of the two orgs. */
export async function moveFor(db, userId, id, now = unixNow()) {
  const row = await db
    .prepare(`SELECT ${DETAILS} FROM package_moves m WHERE m.id = ?2 AND (${isOwner("?1", "m.org")} OR ${isOwner("?1", "m.to_org")})`)
    .bind(userId, id)
    .first();
  if (!row) return null;
  const late = row.outcome === null && row.approved_at === null && row.expires_at <= now;
  return { ...present(row), ...(late && { outcome: "expired", ended_at: row.expires_at }) };
}

/**
 * Open moves to tell this person about on every page: all from orgs of theirs
 * and all that they approved, but only a few offers, because strangers can make those.
 */
export async function moveNotices(db, userId, now = unixNow()) {
  const some = (which, limit) =>
    db.prepare(`SELECT ${DETAILS} FROM package_moves m WHERE m.ended_at IS NULL AND ${which} ORDER BY m.started_at DESC ${limit}`);
  const offered = `m.approved_at IS NULL AND m.expires_at > ?2`;
  const [own, offers] = await db.batch([
    some(`(${isOwner("?1", "m.org")} OR (m.approved_at IS NOT NULL AND ${isOwner("?1", "m.to_org")})) AND (m.approved_at IS NOT NULL OR ${offered})`, "").bind(userId, now),
    some(`${offered} AND ${isOwner("?1", "m.to_org")} AND NOT ${isOwner("?1", "m.org")}`, `LIMIT ${MAX_OFFER_NOTICES}`).bind(userId, now),
  ]);
  return [...own.results, ...offers.results].map(present);
}

/** The id of the move of this package that is under way, or null. */
export const openMove = async (db, org, name) =>
  (await db.prepare("SELECT id FROM package_moves WHERE org = ? AND name = ? AND ended_at IS NULL").bind(org, name).first())?.id ?? null;

/** Why something was refused, for a page or a program. */
export const MOVE_REFUSALS = {
  not_an_owner: "Only an owner of its organization can do this.",
  already_moved: "This package has moved already.",
  nothing_published: "Nothing was published under this name, so there is nothing to move. Publish under the new name instead.",
  move_open: "This package already has an open move. Stop it first.",
  same_name: "That is the name it has now.",
  no_such_org: "Nobody has claimed the organization in that name. Claim it first, or check the spelling.",
  name_not_free: "That name is not free. Another package there has almost the same name, or has moved away from it.",
  too_many_moves: "You have started as many moves as you may in one day. Try again tomorrow.",
  no_such_move: "This move has ended, or it belongs to organizations that you do not own.",
  no_longer_possible: "This move is no longer possible. The person who started it may have left, or the new name was taken.",
  org_busy: "Somebody is publishing to this organization right now. Try again in a minute.",
};
