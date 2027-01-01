/**
 * Accounts and ownership in D1.
 *
 * D1 decides who may write. R2 still decides whether a version exists,
 * because its create-if-absent write is the one atomic claim, and installs
 * read only R2. So an outage here stops publishing and never installs.
 */

import { isOtherRegistryName } from "./native-registry-catalog.js";
import { collisionKey, isLevel, splitPackageSegment } from "./package-segment.js";
import { TOP_LEVEL_DOMAINS } from "./top-level-domains.js";

export const TOKEN_PREFIX = "zpkg_";
export const SESSION_SECONDS = 14 * 24 * 3600;
/** How long somebody new may take to agree to an account. */
export const SIGNUP_SECONDS = 600;
/** How long after signing in a person may claim with that proof. */
export const PROOF_SECONDS = 3600;
export const MAX_TOKEN_DAYS = 365;
export const MAX_ACTIVE_TOKENS = 50;
export const MAX_ORGS_PER_USER = 10;
const HOUR = 3600;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** What one account may publish: how many, in how many seconds. */
export const VERSION_LIMITS = [[5, HOUR], [100, WEEK]];
export const NEW_PACKAGE_LIMITS = [[3, 20 * 60], [10, DAY], [20, WEEK]];
export const MAX_DAILY_BYTES = 1024 ** 3;
export const TOKEN_SCOPES = ["upload", "yank", "claim", "read"];

/**
 * Names that would read as ours, as a toolchain library, as a package manager,
 * or as a well-known host. Every two-letter name is reserved too, because each
 * could be a country's domain. The names of other registries are in
 * `isOtherRegistryName`, domain endings in `TOP_LEVEL_DOMAINS`, and well-known
 * companies in the table `reserved_orgs`.
 */
const RESERVED_ORGS = new Set([
  "admin", "alloc", "api", "atto", "atto-lang", "attolang", "cargo", "core", "crates", "crates-io",
  "go", "maven", "npm", "nuget", "official", "ores", "pip", "pypi", "root", "rubygems", "std",
  "support", "system", "zed", "zed-pkg", "zpkg", "zpkg-net",
  "bitbucket", "cloudflare", "codeberg", "docker", "github", "gitlab", "google", "sourceforge",
  "localhost", "www",
]);

function isReservedOrg(key) {
  const name = key.replace(/-+/g, "-").replace(/-$/, "");
  return name.length <= 2 || RESERVED_ORGS.has(name) || isOtherRegistryName(name)
    || TOP_LEVEL_DOMAINS.has(name) || key.startsWith("xn--");
}

export const unixNow = () => Math.floor(Date.now() / 1000);

export async function sha256Text(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function randomSecret(prefix = "") {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const text = btoa(String.fromCharCode(...bytes));
  return prefix + text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function audit(db, now, actor, action, org, subject) {
  return db
    .prepare("INSERT INTO audit_log (at, actor, action, org, subject) VALUES (?, ?, ?, ?, ?)")
    .bind(now, actor, action, org, subject);
}

/** An address as its hash. Anybody can guess addresses and hash them too, so this only keeps them out of sight. */
const emailHash = (email) => (email ? sha256Text(email.trim().toLowerCase()) : null);
/** The hash of this person's address. A kept sign-up has only that. */
const addressOf = async ({ email = null, emailSha256 = null }) => emailSha256 ?? emailHash(email);

/** SQL for accounts that were never used for anything. `user` is SQL for an id. */
const isUnused = (user) =>
  `NOT EXISTS (SELECT 1 FROM org_members WHERE user_id = ${user})
   AND NOT EXISTS (SELECT 1 FROM orgs WHERE created_by = ${user})
   AND NOT EXISTS (SELECT 1 FROM tokens WHERE user_id = ${user})
   AND NOT EXISTS (SELECT 1 FROM versions WHERE published_by = ${user})
   AND NOT EXISTS (SELECT 1 FROM packages WHERE created_by = ${user})
   AND NOT EXISTS (SELECT 1 FROM uploads WHERE user_id = ${user})
   AND NOT EXISTS (SELECT 1 FROM org_transfers WHERE ${user} IN (started_by, to_user))`;

/**
 * Sign in with what a provider says about a person: `subject` is its permanent
 * id, `login` the name to show, `account` the name it gives them there if that
 * can prove an org name, and `email` an address. Returns `{ userId }`, or
 * `{ error }`: "disabled", "known_email", or "no_account" for somebody new when
 * `create` is false.
 *
 * Sign-ins with the same address are one account. That needs an address which
 * the provider has verified (`emailVerified`), because otherwise anybody could
 * write somebody else's address into a new profile and get their packages.
 */
export async function signIn(db, person, { create = true, now = unixNow() } = {}) {
  const { provider, subject, login } = person;
  const email = await addressOf(person);
  let user = await userOf(db, provider, subject);
  if (!user && email) {
    // An account that is switched off comes first: another provider is no way around that.
    user = await db
      .prepare(
        `SELECT u.id, u.disabled_at FROM identities i JOIN users u ON u.id = i.user_id
         WHERE i.email_sha256 = ? ORDER BY u.disabled_at IS NULL, u.created_at, u.id LIMIT 1`,
      )
      .bind(email)
      .first();
    if (user && !person.emailVerified) return { error: "known_email" };
    if (user && user.disabled_at === null) await addIdentity(db, user.id, person, now);
  }
  if (!user && !create) return { error: "no_account" };
  if (!user) {
    const id = crypto.randomUUID();
    try {
      await db.batch([
        db.prepare("INSERT INTO users (id, login, created_at) VALUES (?, ?, ?)").bind(id, login, now),
        db
          .prepare("INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES (?, ?, ?, ?, ?)")
          .bind(provider, subject, id, login, now),
        audit(db, now, id, "user.create", null, `${provider}:${subject}`),
      ]);
    } catch (error) {
      // Two first sign-ins raced. The batch is one transaction, so the loser
      // left nothing behind and the winner's row is there to read.
      user = await userOf(db, provider, subject);
      if (!user) throw error;
    }
    user ??= { id, disabled_at: null };
  }
  if (user.disabled_at !== null) return { error: "disabled" };
  await refresh(db, user.id, person, now);
  return { userId: user.id };
}

/** Keep what a provider says about somebody new. Only this secret finds it again. */
export async function keepSignup(db, { email, ...person }, now = unixNow()) {
  const secret = randomSecret();
  const kept = JSON.stringify({ ...person, emailSha256: await emailHash(email) });
  await db.batch([
    db.prepare("DELETE FROM signups WHERE expires_at <= ?").bind(now),
    db
      .prepare("INSERT INTO signups (token_sha256, person, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256Text(secret), kept, now + SIGNUP_SECONDS),
  ]);
  return secret;
}

/** The person for `signIn`, or null when the secret is wrong or too old. */
export async function findSignup(db, secret, now = unixNow()) {
  if (!secret) return null;
  const row = await db
    .prepare("SELECT person FROM signups WHERE token_sha256 = ? AND expires_at > ?")
    .bind(await sha256Text(secret), now)
    .first();
  return row && JSON.parse(row.person);
}

export async function endSignup(db, secret) {
  await db.prepare("DELETE FROM signups WHERE token_sha256 = ?").bind(await sha256Text(secret)).run();
}

/**
 * Let a signed-in person use one more provider, whatever its email address.
 * False when it already belongs to another account that is in use.
 */
export async function connectIdentity(db, userId, person, now = unixNow()) {
  const { provider, subject } = person;
  await foldUnused(db, userId, "provider = ?2 AND subject = ?3", provider, subject);
  if (!(await userOf(db, provider, subject))) await addIdentity(db, userId, person, now);
  // Read again, because somebody else may have been quicker.
  if ((await userOf(db, provider, subject)).id !== userId) return false;
  await refresh(db, userId, person, now);
  return true;
}

const userOf = (db, provider, subject) =>
  db
    .prepare(
      `SELECT u.id, u.disabled_at FROM identities i JOIN users u ON u.id = i.user_id
       WHERE i.provider = ? AND i.subject = ?`,
    )
    .bind(provider, subject)
    .first();

const addIdentity = (db, userId, { provider, subject, login }, now) =>
  db.batch([
    db
      .prepare("INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(provider, subject, userId, login, now),
    audit(db, now, userId, "user.link", null, `${provider}:${subject}`),
  ]);

/** Keep what this sign-in says: names, the address, and the account it proves. */
async function refresh(db, userId, person, now) {
  const { provider, subject, login, account = null, emailVerified = false } = person;
  const hash = emailVerified ? await addressOf(person) : null;
  await db.batch([
    db.prepare("DELETE FROM account_proofs WHERE expires_at <= ?").bind(now),
    ...(account === null ? [] : [
      // Whoever had this name before has lost it, also when their proof is still fresh.
      db
        .prepare("DELETE FROM account_proofs WHERE provider = ? AND account = ? AND subject <> ?")
        .bind(provider, account.toLowerCase(), subject),
      // Only the name from this sign-in counts, so a renamed account loses the old one.
      db
        .prepare(
          `INSERT INTO account_proofs (user_id, provider, subject, account, expires_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET account = excluded.account, expires_at = excluded.expires_at`,
        )
        .bind(userId, provider, subject, account.toLowerCase(), now + PROOF_SECONDS),
    ]),
    // The account is shown by the name of one of its sign-ins, and follows that one.
    db
      .prepare("UPDATE users SET login = ?1 WHERE id = ?2 AND login = (SELECT login FROM identities WHERE provider = ?3 AND subject = ?4)")
      .bind(login, userId, provider, subject),
    db
      .prepare("UPDATE identities SET login = ?, email_sha256 = ? WHERE provider = ? AND subject = ?")
      .bind(login, hash, provider, subject),
  ]);
  if (hash) await foldUnused(db, userId, "email_sha256 = ?2", hash);
}

/**
 * Take over the sign-ins of accounts that `match` finds and that were never
 * used. Somebody who has an account from before addresses were kept may get a
 * second, empty one with another provider; this joins the two.
 */
async function foldUnused(db, userId, match, ...values) {
  const unused = `SELECT u.id FROM users u WHERE u.id <> ?1 AND u.disabled_at IS NULL
    AND u.id IN (SELECT user_id FROM identities WHERE ${match}) AND ${isUnused("u.id")}`;
  await db.batch(
    [
      `DELETE FROM sessions WHERE user_id IN (${unused})`,
      `DELETE FROM account_proofs WHERE user_id IN (${unused})`,
      `UPDATE identities SET user_id = ?1 WHERE user_id IN (${unused})`,
    ].map((sql) => db.prepare(sql).bind(userId, ...values)),
  );
}

/** How this person can sign in. */
export async function identitiesOf(db, userId) {
  const { results } = await db
    .prepare("SELECT provider, login, added_at FROM identities WHERE user_id = ? ORDER BY added_at, provider, subject")
    .bind(userId)
    .all();
  return results;
}

export async function createSession(db, userId, now = unixNow()) {
  const secret = randomSecret();
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    db
      .prepare("INSERT INTO sessions (token_sha256, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Text(secret), userId, now, now + SESSION_SECONDS),
  ]);
  return secret;
}

export async function sessionUser(db, secret, now = unixNow()) {
  if (!secret) return null;
  return db
    .prepare(
      `SELECT u.id, u.login FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_sha256 = ? AND s.expires_at > ? AND u.disabled_at IS NULL`,
    )
    .bind(await sha256Text(secret), now)
    .first();
}

export async function endSession(db, secret) {
  await db.prepare("DELETE FROM sessions WHERE token_sha256 = ?").bind(await sha256Text(secret)).run();
}

/** Returns the secret once; only its hash is kept. */
export async function createToken(db, userId, { name, org = null, days, scopes }, now = unixNow()) {
  if (typeof name !== "string" || !/^[^\p{C}]{1,64}$/u.test(name.trim())) return { error: "invalid_name" };
  if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) return { error: "invalid_expiry" };
  const granted = TOKEN_SCOPES.filter((scope) => scopes?.includes(scope));
  if (granted.length === 0 || granted.length !== scopes.length) return { error: "invalid_scope" };
  if (org !== null && granted.includes("claim")) return { error: "claim_needs_all_orgs" };
  if (org !== null && !(await memberRole(db, userId, org))) return { error: "not_a_member" };
  const secret = randomSecret(TOKEN_PREFIX);
  const id = crypto.randomUUID();
  // The limit is part of the insert, so parallel requests cannot pass it.
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO tokens (id, user_id, token_sha256, name, org, created_at, expires_at, scopes)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?9
         WHERE (SELECT count(*) FROM tokens
                WHERE user_id = ?2 AND revoked_at IS NULL AND expires_at > ?6) < ?8`,
      )
      .bind(id, userId, await sha256Text(secret), name.trim(), org, now, now + days * 86400, MAX_ACTIVE_TOKENS, granted.join(" ")),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, org, subject)
         SELECT ?1, ?2, 'token.create', ?3, ?4 WHERE EXISTS (SELECT 1 FROM tokens WHERE id = ?4)`,
      )
      .bind(now, userId, org, id),
  ]);
  return inserted.meta.changes === 1 ? { id, secret } : { error: "too_many_tokens" };
}

export async function revokeToken(db, userId, id, now = unixNow()) {
  const result = await db
    .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(now, id, userId)
    .run();
  if (result.meta.changes !== 1) return false;
  await audit(db, now, userId, "token.revoke", null, id).run();
  return true;
}

export async function tokenPrincipal(db, secret, now = unixNow()) {
  if (typeof secret !== "string" || !secret.startsWith(TOKEN_PREFIX) || secret.length > 128) return null;
  const row = await db
    .prepare(
      `SELECT t.id AS tokenId, t.org AS tokenOrg, t.scopes, u.id AS userId FROM tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_sha256 = ? AND t.expires_at > ? AND t.revoked_at IS NULL AND u.disabled_at IS NULL`,
    )
    .bind(await sha256Text(secret), now)
    .first();
  return row && { ...row, scopes: row.scopes.split(" ") };
}

export async function memberRole(db, userId, org) {
  const row = await db
    .prepare("SELECT role FROM org_members WHERE org = ? AND user_id = ?")
    .bind(org, userId)
    .first();
  return row?.role ?? null;
}

export async function hasMembers(db, org) {
  return (await db.prepare("SELECT 1 FROM org_members WHERE org = ? LIMIT 1").bind(org).first()) !== null;
}

/** SQL that counts towards MAX_ORGS_PER_USER. Names the operator gave do not. `user` is SQL too. */
export const orgsHeldBy = (user) =>
  `(SELECT count(*) FROM org_members held JOIN orgs o ON o.slug = held.org
    WHERE held.user_id = ${user} AND held.role = 'owner' AND o.verified_by IS NOT 'operator')`;

/** Whether this token may change packages in `org`. */
export async function mayWrite(db, principal, org) {
  if (principal.tokenOrg !== null && principal.tokenOrg !== org) return false;
  return (await memberRole(db, principal.userId, org)) !== null;
}

export async function orgId(db, org) {
  return (await db.prepare("SELECT id FROM orgs WHERE slug = ?").bind(org).first())?.id ?? null;
}

/** Replace what this person has shown to be theirs at one provider: `{ subject, account }` for each account. */
export async function saveProofs(db, userId, provider, accounts, now = unixNow()) {
  const owned = JSON.stringify(accounts.map(({ subject, account }) => ({ id: subject, account: account.toLowerCase() })));
  await db.batch([
    // The person's earlier list, and what anyone proved about a name before it changed hands.
    db
      .prepare(
        `DELETE FROM account_proofs WHERE provider = ?2 AND (
           user_id = ?1
           OR EXISTS (SELECT 1 FROM json_each(?3)
                      WHERE value ->> 'account' = account_proofs.account AND value ->> 'id' <> account_proofs.subject))`,
      )
      .bind(userId, provider, owned),
    // One statement for all of them: D1 limits how many a request may run.
    db
      .prepare(
        `INSERT OR REPLACE INTO account_proofs (user_id, provider, subject, account, expires_at)
         SELECT ?1, ?2, value ->> 'id', value ->> 'account', ?4 FROM json_each(?3)`,
      )
      .bind(userId, provider, owned, now + PROOF_SECONDS),
  ]);
}

/** Remember that this person controls a domain. Others may hold the same name under another ending. */
export async function saveDomainProof(db, userId, { domain, name }, now = unixNow()) {
  await db
    .prepare("INSERT OR REPLACE INTO account_proofs (user_id, provider, subject, account, expires_at) VALUES (?, 'dns', ?, ?, ?)")
    .bind(userId, domain, name, now + PROOF_SECONDS)
    .run();
}

/** What this person has just proved, as `{ provider, subject, account }`. For a domain the subject is the domain. */
export async function freshProofs(db, userId, now = unixNow()) {
  const { results } = await db
    .prepare("SELECT provider, subject, account FROM account_proofs WHERE user_id = ? AND expires_at > ? ORDER BY account, provider, subject")
    .bind(userId, now)
    .all();
  return results;
}

/**
 * SQL for the two fresh proofs that an org name belongs to `user`, as `proof`
 * in the form of `orgs.verified_by`, such as `github:123 dns:acme.org` or
 * `github:123 gitlab:456`. No row means no proof. A domain is preferred, and
 * two domains do not count: foo.com and foo.xyz say nothing about `foo`. The arguments are SQL; `key` is the org's collision key.
 * Claims and transfers both decide by this.
 */
export const provenBy = (user, key, now) =>
  `SELECT a.provider || ':' || a.subject || ' ' || b.provider || ':' || b.subject AS proof
   FROM account_proofs a JOIN account_proofs b ON b.user_id = a.user_id AND b.account = a.account AND b.provider <> a.provider
   WHERE a.user_id = ${user} AND a.account = ${key}
     AND a.provider IN ('github', 'gitlab', 'bitbucket') AND a.expires_at > ${now}
     AND b.provider IN ('dns', 'github', 'gitlab', 'bitbucket') AND b.expires_at > ${now}
   ORDER BY b.provider <> 'dns', a.provider <> 'github', a.provider, b.provider, b.subject LIMIT 1`;

/**
 * Claim an org. `foo` takes two fresh proofs: an account `foo` on GitHub,
 * GitLab or Bitbucket, or being an owner of that organization there, and
 * either a domain `foo.<any ending>` or the name on a second of these hosts.
 * One alone is not enough, because foo.com, foo.org and github.com/foo can
 * belong to three different people. `foo_bar` takes the same proofs as
 * `foo-bar`, which a domain can be called. The org stays with its owner when
 * the account is renamed or the domain expires later: whoever has the name next
 * must not get the packages. `verified_by` keeps the accounts' permanent ids
 * and the domain.
 *
 * `hasPackages(org)` reports packages that predate accounts. Such an org has a
 * real owner whom D1 does not know, so a stranger must not be able to take it.
 */
export async function claimOrg(db, userId, org, hasPackages, now = unixNow()) {
  if (!isLevel(org)) return { error: "invalid_org" };
  const key = collisionKey(org);
  if (isReservedOrg(key)) return { error: "org_reserved" };
  const existing = await db
    .prepare("SELECT slug FROM orgs WHERE collision_key = ?")
    .bind(key)
    .first();
  if (existing) {
    if (existing.slug === org && (await memberRole(db, userId, org)) === "owner") {
      return { slug: org, created: false };
    }
    return { error: "org_taken", slug: existing.slug };
  }
  // The table has names without `-`, so `red-hat` is as reserved as `redhat`.
  const reserved = db.prepare("SELECT 1 FROM reserved_orgs WHERE name = ?").bind(key.replaceAll("-", ""));
  if (await reserved.first()) return { error: "org_reserved" };
  if (await hasPackages(org)) return { error: "org_has_packages" };
  // Checked again by the insert, which has the last word.
  const proven = await db.prepare(provenBy("?1", "?2", "?3")).bind(userId, key, now).first();
  if (!proven) return { error: "org_unproven" };
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO orgs (slug, collision_key, created_by, created_at, id, verified_by)
         SELECT ?1, ?2, ?3, ?4, ?6, proof FROM (${provenBy("?3", "?2", "?4")})
         WHERE ${orgsHeldBy("?3")} < ?5
         ON CONFLICT DO NOTHING`,
      )
      .bind(org, key, userId, now, MAX_ORGS_PER_USER, crypto.randomUUID()),
    // Both read back the row just inserted, so a lost race or a reached limit
    // grants nothing. The audit entry goes first, while no owner exists yet.
    db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, org, subject)
         SELECT ?1, ?2, 'org.claim', ?3, ?3 FROM orgs
         WHERE slug = ?3 AND created_by = ?2 AND NOT EXISTS (SELECT 1 FROM org_members WHERE org = ?3)`,
      )
      .bind(now, userId, org),
    db
      .prepare(
        `INSERT INTO org_members (org, user_id, role)
         SELECT slug, created_by, 'owner' FROM orgs WHERE slug = ?1 AND created_by = ?2
         ON CONFLICT DO NOTHING`,
      )
      .bind(org, userId),
  ]);
  if (inserted.meta.changes === 1) return { slug: org, created: true };
  const winner = await db.prepare("SELECT slug FROM orgs WHERE collision_key = ?").bind(key).first();
  return winner ? { error: "org_taken", slug: winner.slug } : { error: "too_many_orgs" };
}

/**
 * Reserve the package name before anything is uploaded. Returns null, or the
 * existing org or package whose spelling differs only in `-` and `_`.
 *
 * The operator credential may publish to an org nobody has claimed. That
 * records the org without an owner, so nobody can claim it afterwards.
 */
export async function reservePackage(db, principal, org, name, now = unixNow()) {
  if (principal.operator) {
    await db
      .prepare("INSERT INTO orgs (slug, collision_key, created_at, id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(org, collisionKey(org), now, crypto.randomUUID())
      .run();
    const holder = await db
      .prepare("SELECT slug FROM orgs WHERE collision_key = ?")
      .bind(collisionKey(org))
      .first();
    if (holder.slug !== org) return holder.slug;
  }
  await db
    .prepare(
      `INSERT INTO packages (org, name, collision_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .bind(org, name, collisionKey(name), now, now)
    .run();
  const holder = await db
    .prepare("SELECT name FROM packages WHERE org = ? AND collision_key = ?")
    .bind(org, collisionKey(name))
    .first();
  return holder.name === name ? null : holder.name;
}

/** SQL: this account is below all of `limits`. ?1 is the account and ?2 the time. */
const isBelow = (limits, table, user, at) =>
  limits.map(([most, seconds]) => `(SELECT count(*) FROM ${table} WHERE ${user} = ?1 AND ${at} > ?2 - ${seconds}) < ${most}`).join(" AND ");

/**
 * Count one upload of a new version, and reserve its package if that is new
 * too. Returns null, or what `reachedLimit` says.
 *
 * Checking and counting are one statement, so uploads at the same time cannot
 * all pass on the same free place. A package with another spelling of the name
 * counts nothing here; `reservePackage` refuses it.
 */
export async function countUpload(db, userId, org, name, size, now = unixNow()) {
  const id = crypto.randomUUID();
  const key = collisionKey(name);
  const [, counted] = await db.batch([
    db.prepare("DELETE FROM uploads WHERE user_id = ? AND at <= ?").bind(userId, now - WEEK),
    db
      .prepare(
        `INSERT INTO uploads (id, user_id, at, size) SELECT ?3, ?1, ?2, ?4
         WHERE ${isBelow(VERSION_LIMITS, "uploads", "user_id", "at")}
           AND (SELECT coalesce(sum(size), 0) FROM uploads WHERE user_id = ?1 AND at > ?2 - ${DAY}) + ?4 <= ${MAX_DAILY_BYTES}
           AND (EXISTS (SELECT 1 FROM packages WHERE org = ?5 AND name = ?6)
             OR (NOT EXISTS (SELECT 1 FROM packages WHERE org = ?5 AND collision_key = ?7)
               AND ${isBelow(NEW_PACKAGE_LIMITS, "packages", "created_by", "created_at")}))`,
      )
      .bind(userId, now, id, size, org, name, key),
    db
      .prepare(
        `INSERT INTO packages (org, name, collision_key, created_at, updated_at, created_by)
         SELECT ?1, ?2, ?3, ?4, ?4, ?5 WHERE EXISTS (SELECT 1 FROM uploads WHERE id = ?6) ON CONFLICT DO NOTHING`,
      )
      .bind(org, name, key, now, userId, id),
  ]);
  return counted.meta.changes > 0 ? null : reachedLimit(db, userId, org, name, size, now);
}

/** The limit that stops this upload, as `{ limit, most, seconds, wait }` with `wait` in seconds, or null. */
export async function reachedLimit(db, userId, org, name, size, now = unixNow()) {
  const [known, ...oldest] = await db.batch([
    db.prepare("SELECT 1 FROM packages WHERE org = ? AND collision_key = ?").bind(org, collisionKey(name)),
    // A limit of 5 is reached while the fifth newest still counts.
    ...VERSION_LIMITS.map(([most]) =>
      db.prepare("SELECT at FROM uploads WHERE user_id = ? ORDER BY at DESC LIMIT 1 OFFSET ?").bind(userId, most - 1)),
    ...NEW_PACKAGE_LIMITS.map(([most]) =>
      db.prepare("SELECT created_at AS at FROM packages WHERE created_by = ? ORDER BY created_at DESC LIMIT 1 OFFSET ?").bind(userId, most - 1)),
    // The newest upload that leaves no room for this one, together with those after it.
    db
      .prepare(
        `SELECT max(at) AS at FROM (SELECT at, sum(size) OVER (ORDER BY at DESC, id) AS used FROM uploads WHERE user_id = ? AND at > ?)
         WHERE used + ? > ${MAX_DAILY_BYTES}`,
      )
      .bind(userId, now - DAY, size),
  ]);
  const limits = [
    ...VERSION_LIMITS.map((limit) => ["versions", ...limit]),
    ...NEW_PACKAGE_LIMITS.map((limit) => ["packages", ...limit]),
    ["bytes", MAX_DAILY_BYTES, DAY],
  ];
  const reached = limits
    .map(([limit, most, seconds], n) => ({ limit, most, seconds, wait: (oldest[n].results[0]?.at ?? -Infinity) + seconds - now }))
    .filter(({ limit, wait }) => wait > 0 && (limit !== "packages" || known.results.length === 0));
  // The one that lasts longest, so that nobody waits for nothing.
  return reached.sort((a, b) => b.wait - a.wait)[0] ?? null;
}

/**
 * Record a version that R2 already holds. Safe to repeat. `record` is what R2
 * keeps beside the version; a version from before accounts has only its time.
 */
export async function recordVersion(db, { org, name, version }, metadata, record) {
  const received = Math.floor(Date.parse(record.receivedAt) / 1000);
  const isNew = "NOT EXISTS (SELECT 1 FROM versions WHERE org = ?1 AND name = ?2 AND version = ?3)";
  // The version row goes last, so the first two statements still see whether
  // it is new. The batch is one transaction.
  await db.batch([
    db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, org, subject)
         SELECT ?4, ?5, 'version.publish', ?1, ?2 || '@' || ?3 WHERE ${isNew}`,
      )
      .bind(org, name, version, received, record.userId ?? "operator"),
    db
      .prepare(
        `UPDATE packages SET description = ?4, repo_url = ?5, updated_at = ?6
         WHERE org = ?1 AND name = ?2 AND ${isNew}`,
      )
      .bind(org, name, version, metadata.package?.description ?? null, metadata.package?.repo_url ?? null, received),
    db
      .prepare(
        `INSERT INTO versions (org, name, version, sha256, size, org_id, repo_check, repo_id,
           published_by, token_id, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .bind(
        org, name, version, metadata.sha256, metadata.size, record.orgId ?? null, record.repoCheck ?? "none",
        record.repoId === undefined ? null : Number(record.repoId), record.userId ?? null, record.tokenId ?? null, received,
      ),
  ]);
}

export async function wasRemoved(db, { org, name, version }) {
  const row = await db
    .prepare("SELECT removed_at FROM versions WHERE org = ? AND name = ? AND version = ?")
    .bind(org, name, version)
    .first();
  return row !== null && row.removed_at !== null;
}

/** False for an account that is switched off or does not exist. */
export async function isActiveUser(db, userId) {
  return (await db.prepare("SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL").bind(userId).first()) !== null;
}

export async function recordYank(db, principal, { org, name, version }, yanked, now = unixNow()) {
  await db.batch([
    db
      .prepare("UPDATE versions SET yanked = ? WHERE org = ? AND name = ? AND version = ?")
      .bind(yanked ? 1 : 0, org, name, version),
    audit(db, now, principal.userId ?? "operator", yanked ? "version.yank" : "version.unyank", org, `${name}@${version}`),
  ]);
}

/** Published versions after `after`, oldest first, without those taken down. `next` is null at the end. */
export async function listChanges(db, after, limit) {
  const { results } = await db
    .prepare(
      `SELECT rowid AS seq, org, name, version, sha256, size, yanked FROM versions
       WHERE rowid > ? AND removed_at IS NULL ORDER BY rowid LIMIT ?`,
    )
    .bind(after, limit)
    .all();
  return {
    items: results
      .filter((row) => !isOtherRegistryName(row.org))
      .map((row) => ({ ...row, yanked: row.yanked === 1 })),
    next: results.length === limit ? results.at(-1).seq : null,
  };
}

/** Packages with at least one version, newest first, optionally matching `query`. */
export async function searchPackages(db, query, limit, offset = 0) {
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const where = `EXISTS (SELECT 1 FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0)
    AND (p.org || '/' || p.name LIKE ?1 ESCAPE '\\' OR p.description LIKE ?1 ESCAPE '\\')`;
  const [items, total] = await db.batch([
    db
      .prepare(
        `SELECT p.org, p.name, p.description,
           (SELECT v.version FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0
            ORDER BY v.received_at DESC, v.rowid DESC LIMIT 1) AS latest
         FROM packages p WHERE ${where} ORDER BY p.updated_at DESC, p.org, p.name LIMIT ?2 OFFSET ?3`,
      )
      .bind(pattern, limit, offset),
    db.prepare(`SELECT count(*) AS n FROM packages p WHERE ${where}`).bind(pattern),
  ]);
  const shown = items.results.filter((row) => !isOtherRegistryName(row.org));
  return {
    items: shown.map(({ org, name, ...rest }) =>
      Object.fromEntries(
        Object.entries({ org, ...splitPackageSegment(name), ...rest }).filter(([, value]) => value !== null),
      ),
    ),
    total: total.results[0].n - (items.results.length - shown.length),
  };
}

export async function accountOverview(db, userId, now = unixNow()) {
  const [orgs, tokens] = await db.batch([
    db
      .prepare(
        `SELECT m.org, m.role, o.verified_by FROM org_members m JOIN orgs o ON o.slug = m.org
         WHERE m.user_id = ? ORDER BY m.org`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT id, name, org, scopes, expires_at FROM tokens
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC`,
      )
      .bind(userId, now),
  ]);
  return { orgs: orgs.results, tokens: tokens.results };
}

export const PACKAGES_PER_PAGE = 50;
const VERSION_COUNT = "(SELECT count(*) FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.removed_at IS NULL)";
/** Rows of a query for one more than fits on a page. */
const onePage = (rows) => ({ items: rows.slice(0, PACKAGES_PER_PAGE), more: rows.length > PACKAGES_PER_PAGE });

/** Packages in all orgs of this person, the last changed first. */
export async function packagesOfUser(db, userId, offset) {
  const { results } = await db
    .prepare(
      `SELECT p.org, p.name, p.description, p.updated_at, ${VERSION_COUNT} AS versions
       FROM org_members m JOIN packages p ON p.org = m.org
       WHERE m.user_id = ? ORDER BY p.updated_at DESC, p.org, p.name LIMIT ? OFFSET ?`,
    )
    .bind(userId, PACKAGES_PER_PAGE + 1, offset)
    .all();
  return onePage(results);
}

/** SQL for the versions of package `p` that can be newly installed. */
const AVAILABLE = "FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0 AND v.removed_at IS NULL";

/** The orgs that have a package to install, by name. */
export async function publicOrgs(db, offset = 0) {
  const { results } = await db
    .prepare(
      `SELECT o.slug, o.verified_by IS NOT NULL AS verified, count(*) AS packages, max(p.updated_at) AS updated_at
       FROM packages p JOIN orgs o ON o.slug = p.org
       WHERE EXISTS (SELECT 1 ${AVAILABLE}) GROUP BY o.slug ORDER BY o.slug LIMIT ? OFFSET ?`,
    )
    .bind(PACKAGES_PER_PAGE + 1, offset)
    .all();
  const { items, more } = onePage(results);
  return { items: items.filter(({ slug }) => !isOtherRegistryName(slug)), more };
}

/** What anybody may see of an org, or null while it has no package to install. */
export async function publicOrg(db, org, offset = 0) {
  if (isOtherRegistryName(org)) return null;
  const [found, packages] = await db.batch([
    db.prepare("SELECT slug, verified_by IS NOT NULL AS verified FROM orgs WHERE slug = ?").bind(org),
    db
      .prepare(
        `SELECT p.org, p.name, p.description, p.updated_at, (SELECT count(*) ${AVAILABLE}) AS versions FROM packages p
         WHERE p.org = ? AND EXISTS (SELECT 1 ${AVAILABLE}) ORDER BY p.updated_at DESC, p.name LIMIT ? OFFSET ?`,
      )
      .bind(org, PACKAGES_PER_PAGE + 1, offset),
  ]);
  if (found.results.length !== 1 || packages.results.length === 0) return null;
  return { ...found.results[0], packages: onePage(packages.results) };
}

/** What anybody may see of a package with its last 200 versions, or null when none can be installed. */
export async function publicPackage(db, org, name) {
  if (isOtherRegistryName(org)) return null;
  const [found, versions] = await db.batch([
    db.prepare("SELECT description, repo_url FROM packages WHERE org = ? AND name = ?").bind(org, name),
    db
      .prepare(
        `SELECT v.version, v.size, v.received_at FROM packages p JOIN versions v ON v.org = p.org AND v.name = p.name
         WHERE p.org = ? AND p.name = ? AND v.yanked = 0 AND v.removed_at IS NULL
         ORDER BY v.received_at DESC, v.rowid DESC LIMIT 200`,
      )
      .bind(org, name),
  ]);
  return versions.results.length ? { ...found.results[0], versions: versions.results } : null;
}

/** One package with its last 200 versions, or null unless this person belongs to its org. */
export async function packageOfUser(db, userId, org, name) {
  const [found, versions] = await db.batch([
    db
      .prepare(
        `SELECT p.org, p.name, p.description, p.repo_url FROM packages p JOIN org_members m ON m.org = p.org
         WHERE m.user_id = ? AND p.org = ? AND p.name = ?`,
      )
      .bind(userId, org, name),
    db
      .prepare(
        `SELECT v.version, v.size, v.received_at, v.yanked, u.login AS publisher
         FROM versions v JOIN org_members m ON m.org = v.org LEFT JOIN users u ON u.id = v.published_by
         WHERE m.user_id = ? AND v.org = ? AND v.name = ? AND v.removed_at IS NULL
         ORDER BY v.received_at DESC, v.rowid DESC LIMIT 200`,
      )
      .bind(userId, org, name),
  ]);
  return found.results.length === 1 ? { ...found.results[0], versions: versions.results } : null;
}

/** An org with its packages, members and latest changes, or null unless this person belongs to it. */
export async function orgOfUser(db, userId, org, offset = 0) {
  const belongs = "EXISTS (SELECT 1 FROM org_members WHERE org = ?1 AND user_id = ?2)";
  const [found, members, activity, packages] = await db.batch([
    db.prepare(`SELECT slug, id, verified_by FROM orgs WHERE slug = ?1 AND ${belongs}`).bind(org, userId),
    db
      .prepare(
        `SELECT u.login, m.role FROM org_members m JOIN users u ON u.id = m.user_id
         WHERE m.org = ?1 AND ${belongs} ORDER BY m.role, u.login`,
      )
      .bind(org, userId),
    db
      .prepare(
        `SELECT a.at, a.action, a.subject, coalesce(u.login, a.actor) AS actor
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor
         WHERE a.org = ?1 AND ${belongs} ORDER BY a.seq DESC LIMIT 50`,
      )
      .bind(org, userId),
    db
      .prepare(
        `SELECT p.org, p.name, p.description, p.updated_at, ${VERSION_COUNT} AS versions FROM packages p
         WHERE p.org = ?1 AND ${belongs} ORDER BY p.updated_at DESC, p.name LIMIT ?3 OFFSET ?4`,
      )
      .bind(org, userId, PACKAGES_PER_PAGE + 1, offset),
  ]);
  if (found.results.length !== 1) return null;
  return { ...found.results[0], members: members.results, activity: activity.results, packages: onePage(packages.results) };
}
