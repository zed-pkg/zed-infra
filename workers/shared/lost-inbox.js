/**
 * Another primary address for somebody who cannot read the inbox of the present
 * one, which otherwise approves every change (`account-emails.js`).
 *
 * In its place come a week of waiting and a warning to the old address, whose
 * link stops it. Whoever still reads that inbox, or is signed in, can end it.
 * So does another authenticator app or another primary address in the meantime.
 */

import { randomSecret, sha256Text, unixNow } from "./registry-db.js";

const DAY = 86400;
export const LOST_INBOX_DAYS = 7;
/** How long somebody has after the wait, until they have to start again. */
export const LOST_INBOX_OPEN_DAYS = 14;

/** SQL that is true when row `l` still counts at the time `now`. */
export const isOpen = (now) => `l.ready_at > ${now} - ${LOST_INBOX_OPEN_DAYS * DAY}
  AND EXISTS (SELECT 1 FROM authenticators a WHERE a.user_id = l.user_id AND a.added_at = l.app_added_at)`;

/** What waits for this account, as `{ old_email, new_email, ready_at, ready }`, or null. */
export async function lostInbox(db, userId, now = unixNow()) {
  const row = await db
    .prepare(`SELECT old_email, new_email, ready_at FROM lost_inboxes l WHERE user_id = ?1 AND ${isOpen("?2")}`)
    .bind(userId, now)
    .first();
  return row && { ...row, ready: row.ready_at <= now };
}

/** The secret for the link in the warning. The warning goes out first, so that nothing waits without one. */
export const newStopSecret = () => randomSecret();

/** When a wait that starts now is over. */
export const readyAt = (now = unixNow()) => now + LOST_INBOX_DAYS * DAY;

/** False when the account has no app. */
export async function waitForInbox(db, userId, { oldEmail, newEmail, secret }, now = unixNow()) {
  const [started] = await db.batch([
    db
      .prepare(
        `INSERT INTO lost_inboxes (user_id, old_email, new_email, ready_at, app_added_at, stop_sha256)
         SELECT ?1, ?2, ?3, ?4, added_at, ?5 FROM authenticators WHERE user_id = ?1
         ON CONFLICT (user_id) DO UPDATE SET old_email = excluded.old_email, new_email = excluded.new_email,
           ready_at = excluded.ready_at, app_added_at = excluded.app_added_at, stop_sha256 = excluded.stop_sha256`,
      )
      .bind(userId, oldEmail, newEmail, readyAt(now), await sha256Text(secret)),
    db.prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.inbox.lost', NULL, ?2 WHERE changes() = 1").bind(now, userId),
  ]);
  return started.meta.changes === 1;
}

/** Whether the link of a warning still stops something. */
export async function canStop(db, secret, now = unixNow()) {
  return (await db.prepare(`SELECT 1 FROM lost_inboxes l WHERE stop_sha256 = ?1 AND ${isOpen("?2")}`).bind(await sha256Text(secret), now).first()) !== null;
}

/** End the wait, by the `secret` of the link or for the person who is signed in. The log does not say who had the link. */
export async function stopWait(db, { secret, userId }, now = unixNow()) {
  const [column, value] = secret ? ["stop_sha256", await sha256Text(secret)] : ["user_id", userId];
  const [, stopped] = await db.batch([
    db
      .prepare(`INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.inbox.stop', NULL, user_id FROM lost_inboxes WHERE ${column} = ?3`)
      .bind(now, secret ? "email" : userId, value),
    db.prepare(`DELETE FROM lost_inboxes WHERE ${column} = ?1`).bind(value),
  ]);
  return stopped.meta.changes === 1;
}
