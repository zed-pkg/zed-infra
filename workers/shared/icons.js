/** The pictures of orgs and packages in D1. Owners upload them, and everybody can see them. */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

const DAY = 24 * 3600;
/** How often the pictures of one org and its packages may change in a day. */
export const MAX_DAILY_CHANGES = 50;

/** `{ type, bytes }`, or null. */
export async function iconAt(db, sha256) {
  const row = await db.prepare("SELECT type, data FROM icons WHERE sha256 = ?").bind(sha256).first();
  return row && { type: row.type, bytes: Buffer.from(row.data, "base64") };
}

/**
 * Sets the picture of an org, or of its package `name`, to one from
 * `cleanIcon`, or removes it when `icon` is null. Returns null, "not_found" or
 * "too_often". Only an owner finds anything.
 */
export async function setIcon(db, userId, { org, name = null }, icon, now = Math.floor(Date.now() / 1000)) {
  const [table, where] = name === null ? ["orgs", "slug = ?1 AND ?2 IS NULL"] : ["packages", "org = ?1 AND name = ?2"];
  const owned = `${where} AND EXISTS (SELECT 1 FROM org_members WHERE org = ?1 AND user_id = ?3 AND role = 'owner')`;
  const [found, changes] = await db.batch([
    db.prepare(`SELECT icon FROM ${table} WHERE ${owned}`).bind(org, name, userId),
    db
      .prepare("SELECT count(*) AS n FROM audit_log WHERE org = ? AND at > ? AND action IN ('org.icon', 'package.icon')")
      .bind(org, now - DAY),
  ]);
  if (found.results.length === 0) return "not_found";
  const before = found.results[0].icon;
  const sha256 = icon && createHash("sha256").update(icon.bytes).digest("hex");
  if (before === sha256) return null;
  // Taking a picture away always works.
  if (icon && changes.results[0].n >= MAX_DAILY_CHANGES) return "too_often";
  await db.batch([
    ...(icon
      ? [db.prepare("INSERT INTO icons (sha256, type, data) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").bind(sha256, icon.type, icon.bytes.toString("base64"))]
      : []),
    db
      .prepare(`INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?4, ?3, ?5, ?1, coalesce(?2, ?1) FROM ${table} WHERE ${owned}`)
      .bind(org, name, userId, now, name === null ? "org.icon" : "package.icon"),
    db.prepare(`UPDATE ${table} SET icon = ?4 WHERE ${owned}`).bind(org, name, userId, sha256),
    db
      .prepare(
        `DELETE FROM icons WHERE sha256 IN (?, ?) AND NOT EXISTS (SELECT 1 FROM orgs o WHERE o.icon = icons.sha256)
         AND NOT EXISTS (SELECT 1 FROM packages p WHERE p.icon = icons.sha256)`,
      )
      .bind(before, sha256),
  ]);
  return null;
}

/** What the pictures of these are made from: `{ orgs, packages }`, for a list of `{ org, name }` with or without a name. */
export async function iconsOf(db, refs) {
  const [orgs, packages] = await db.batch([
    db
      .prepare("SELECT slug, icon, verified_by IS 'operator' AS given FROM orgs WHERE slug IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify([...new Set(refs.map(({ org }) => org))])),
    db
      .prepare(
        `SELECT p.org, p.name, p.icon, p.hosts, p.repo_url FROM json_each(?) AS wanted
         JOIN packages p ON p.org = wanted.value ->> 'org' AND p.name = wanted.value ->> 'name'`,
      )
      .bind(JSON.stringify(refs.filter(({ name }) => name).map(({ org, name }) => ({ org, name })))),
  ]);
  return { orgs: orgs.results, packages: packages.results };
}
