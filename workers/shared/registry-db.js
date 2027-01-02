/**
 * Accounts and ownership in D1.
 *
 * D1 decides who may write. R2 still decides whether a version exists,
 * because its create-if-absent write is the one atomic claim, and installs
 * read only R2. So an outage here stops publishing and never installs.
 */

import { isOtherRegistryName } from "./native-registry-catalog.js";
import { contactEmail, hasPage, packagesFindable, publicContact, SEEN } from "./org-privacy.js";
import { collisionKey, isDomainOrg, isOrg, reversed, splitPackageSegment, usernameKey } from "./package-segment.js";
import { sourceHosts } from "./source-hosts.js";
import { chosenScopes, scopesOf } from "./token-scopes.js";
import { TOP_LEVEL_DOMAINS } from "./top-level-domains.js";

export const TOKEN_PREFIX = "zpkg_";
export const SESSION_SECONDS = 14 * 24 * 3600;
/** How long somebody may take to choose an account, and then to enter a code. */
export const SIGNUP_SECONDS = 600;
/** How long after signing in a person may claim with that proof. */
export const PROOF_SECONDS = 3600;
export const MAX_TOKEN_DAYS = 365;
export const MAX_ACTIVE_TOKENS = 50;
export const MAX_ORGS_PER_USER = 10;
/**
 * How many accounts may share one email address, and how many may share one
 * account at a service, such as one GitHub account. Each is counted by itself.
 */
export const MAX_ACCOUNTS = 5;
const HOUR = 3600;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** What one account may publish: how many, in how many seconds. */
export const VERSION_LIMITS = [[5, HOUR], [100, WEEK]];
export const NEW_PACKAGE_LIMITS = [[3, 20 * 60], [10, DAY], [20, WEEK]];
export const MAX_DAILY_BYTES = 1024 ** 3;

/**
 * Names that would read as ours, as a toolchain library, as a package manager,
 * or as a well-known host. Every two-letter name is reserved too, because each
 * could be a country's domain. The names of other registries are in
 * `isOtherRegistryName`, domain endings in `TOP_LEVEL_DOMAINS`, and well-known
 * companies in the table `reserved_orgs`.
 */
export const RESERVED_ORGS = new Set([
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

const plain = (email) => email.trim().toLowerCase();

/** The addresses that the provider has verified, the main one first. */
export function verifiedEmails({ email, emailVerified, moreEmails = [] }) {
  const all = [...(email && emailVerified ? [email] : []), ...moreEmails];
  return [...new Set(all.filter((one) => typeof one === "string" && one.includes("@")).map(plain))];
}

/**
 * SQL for the ids of accounts that have one of these addresses: `emails` is a
 * JSON list, and `hashes` has the same ones for sign-ins from before 0011. An
 * address that waits for its approval in an account does not count there.
 */
const withEmail = (emails, hashes) =>
  `SELECT i.user_id FROM identity_emails e JOIN identities i ON i.provider = e.provider AND i.subject = e.subject
   WHERE e.email IN (SELECT value FROM json_each(${emails}))
     AND NOT EXISTS (SELECT 1 FROM held_emails h WHERE h.user_id = i.user_id AND h.email = e.email)
   UNION SELECT user_id FROM identities WHERE email_sha256 IN (SELECT value FROM json_each(${hashes}))`;

const hashesOf = async (emails) => JSON.stringify(await Promise.all(emails.map(sha256Text)));

/**
 * SQL for the ids of all accounts of the person behind `user`, which is SQL
 * too: those that share a sign-in or a verified address with it.
 */
const samePerson = (user) =>
  `SELECT ${user}
   UNION SELECT other.user_id FROM identities mine
     JOIN identities other ON other.provider = mine.provider AND other.subject = mine.subject WHERE mine.user_id = ${user}
   UNION SELECT other.user_id FROM identities mine
     JOIN identity_emails a ON a.provider = mine.provider AND a.subject = mine.subject
     JOIN identity_emails b ON b.email = a.email
     JOIN identities other ON other.provider = b.provider AND other.subject = b.subject WHERE mine.user_id = ${user}`;

/**
 * The accounts that this sign-in may open, the oldest first: those it has
 * opened before (`own`), and those with one of its addresses. That needs an
 * address which the provider has verified, because otherwise anybody could
 * write somebody else's into a new profile and get their packages.
 *
 * `disabled` says that one of them is switched off. Then only those opened
 * before are left, because another provider is no way around that.
 */
export async function accountsFor(db, person) {
  const emails = verifiedEmails(person);
  const { results } = await db
    .prepare(
      `SELECT u.id, coalesce(u.username, u.login) AS login, u.username, u.avatar, u.created_at, u.disabled_at,
         EXISTS (SELECT 1 FROM identities WHERE user_id = u.id AND provider = ?1 AND subject = ?2) AS own
       FROM users u WHERE u.id IN (
         SELECT user_id FROM identities WHERE provider = ?1 AND subject = ?2 UNION ${withEmail("?3", "?4")})
       ORDER BY u.created_at, u.id`,
    )
    .bind(person.provider, person.subject, JSON.stringify(emails), await hashesOf(emails))
    .all();
  const disabled = results.some((user) => user.disabled_at !== null);
  return { disabled, accounts: results.filter((user) => user.disabled_at === null && (user.own || !disabled)) };
}

/** SQL for the addresses in the JSON list ?3 that `MAX_ACCOUNTS` accounts other than ?4 have already. */
const FULL_EMAILS = `SELECT p.value ->> 'email' AS email FROM json_each(?3) p
  WHERE (SELECT count(*) FROM (${withEmail("json_array(p.value ->> 'email')", "json_array(p.value ->> 'hash')")}) WHERE user_id IS NOT ?4) >= ${MAX_ACCOUNTS}`;
/** The same for the sign-in itself: provider ?1 and subject ?2. */
const SERVICE_IS_FULL = `(SELECT count(*) FROM identities WHERE provider = ?1 AND subject = ?2 AND user_id IS NOT ?4) >= ${MAX_ACCOUNTS}`;
/** True when this sign-in may join account ?4, or a new one when that is NULL. */
const HAS_ROOM = `NOT ${SERVICE_IS_FULL} AND NOT EXISTS (${FULL_EMAILS})`;

/** The values ?1 to ?4 for these. */
const roomFor = async (person, userId, emails = verifiedEmails(person)) => {
  const hashed = await Promise.all(emails.map(async (email) => ({ email, hash: await sha256Text(email) })));
  return [person.provider, person.subject, JSON.stringify(hashed), userId];
};

/** A new account needs an address that the service has verified. Accounts from before this rule stay as they are. */
const lacksEmail = (person) => verifiedEmails(person).length === 0;

/**
 * Why this sign-in cannot join one more account (`userId`, or a new one):
 * "service_full", "email_full" with that `email`, "no_verified_email" for a new
 * one, or null when it can. `emails` are those to count.
 */
export async function accountLimit(db, person, userId = null, emails = undefined) {
  if (userId === null && lacksEmail(person)) return { error: "no_verified_email" };
  const row = await db
    .prepare(`SELECT ${SERVICE_IS_FULL} AS service, (${FULL_EMAILS} LIMIT 1) AS email`)
    .bind(...(await roomFor(person, userId, emails)))
    .first();
  if (row.service) return { error: "service_full" };
  return row.email === null ? null : { error: "email_full", email: row.email };
}

/** Somebody here uses this address, and the provider does not say that it has verified it. */
async function isKnownEmail(db, { email, emailVerified }) {
  if (!email || emailVerified) return false;
  const found = await db.prepare(`${withEmail("?1", "?2")} LIMIT 1`).bind(JSON.stringify([plain(email)]), await hashesOf([plain(email)])).first();
  return found !== null;
}

/**
 * Who this is, from what a provider says about a person: `subject` is its
 * permanent id, `login` the name to show, `account` the name it gives them
 * there if that can prove an org name, and `email` and `moreEmails` are
 * addresses. Returns `{ accounts }`, which is empty for somebody new, or
 * `{ error }`: "disabled", "known_email", or "no_verified_email" for somebody
 * new who cannot have an account. This alone signs nobody in: a code
 * from their authenticator app is still to come.
 */
export async function findPerson(db, person) {
  const { accounts, disabled } = await accountsFor(db, person);
  if (accounts.length > 0) return { accounts };
  if (disabled) return { error: "disabled" };
  if (await isKnownEmail(db, person)) return { error: "known_email" };
  return lacksEmail(person) ? { error: "no_verified_email" } : { accounts };
}

/**
 * Why this sign-in cannot open one of the accounts in `accountsFor`, or null.
 * The account has one of its addresses already, so only the sign-in itself is
 * counted. Otherwise another address could keep people out of their account.
 */
export const openLimit = async (db, person, account) => (account.own ? null : accountLimit(db, person, account.id, []));

/** Let this sign-in into one of the accounts in `accountsFor`. Only after the second step, because it is lasting. */
export async function openAccount(db, person, userId, now = unixNow()) {
  const chosen = (await accountsFor(db, person)).accounts.find(({ id }) => id === userId);
  if (!chosen) return { error: "no_account" };
  // Counted as in `openLimit`.
  if (!chosen.own && !(await addIdentity(db, userId, person, now, []))) return { error: "service_full" };
  await refresh(db, userId, person, now);
  return { userId };
}

/** This account as in `accountsFor`, when it has this sign-in or one of its addresses, or undefined. */
export const accountFor = async (db, person, userId) => (await accountsFor(db, person)).accounts.find(({ id }) => id === userId);

/** Why `connectIdentity` would refuse, or null. */
export async function connectProblem(db, userId, person) {
  if ((await accountsFor(db, person)).disabled) return { error: "disabled" };
  return accountLimit(db, person, userId);
}

/** A new account, also for somebody who has one already. `username` has passed `usernameRefusal`, and is checked again here. */
export async function createAccount(db, person, username = null, now = unixNow()) {
  const { provider, subject, login } = person;
  const { accounts, disabled } = await accountsFor(db, person);
  if (disabled) return { error: "disabled" };
  if (lacksEmail(person)) return { error: "no_verified_email" };
  const id = crypto.randomUUID();
  const key = username && usernameKey(username);
  const [, created] = await db.batch([
    // Other accounts with this sign-in do not get its new addresses by this.
    await holdEmails(db, person, now),
    // Two clicks at the same time create one account, and two services at the same time keep to the limits.
    db
      .prepare(
        `INSERT INTO users (id, login, created_at, username) SELECT ?5, ?6, ?7, ?9
         WHERE (SELECT count(*) FROM identities WHERE provider = ?1 AND subject = ?2) = ?8 AND ${HAS_ROOM}
           AND NOT EXISTS (SELECT 1 FROM usernames WHERE collision_key = ?10)`,
      )
      .bind(...(await roomFor(person, null)), id, login, now, accounts.filter(({ own }) => own).length, username, key),
    db
      .prepare("INSERT INTO usernames (collision_key, username, user_id, since) SELECT ?2, username, id, created_at FROM users WHERE id = ?1 AND username IS NOT NULL")
      .bind(id, key),
    db
      .prepare(
        `INSERT INTO identities (provider, subject, user_id, login, added_at)
         SELECT ?1, ?2, id, login, created_at FROM users WHERE id = ?3`,
      )
      .bind(provider, subject, id),
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT created_at, id, 'user.create', NULL, ?2 FROM users WHERE id = ?1")
      .bind(id, `${provider}:${subject}`),
    ...keepEmails(db, person),
  ]);
  if (created.meta.changes === 0) return (await accountLimit(db, person)) ?? { error: "created_already" };
  await refresh(db, id, person, now);
  return { userId: id };
}

/** Keep what a provider says about somebody who has to decide something first. Only this secret finds it again. */
export async function keepSignup(db, person, now = unixNow()) {
  const secret = randomSecret();
  await db.batch([
    db.prepare("DELETE FROM signups WHERE expires_at <= ?").bind(now),
    db
      .prepare("INSERT INTO signups (token_sha256, person, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256Text(secret), JSON.stringify(person), now + SIGNUP_SECONDS),
  ]);
  return secret;
}

/**
 * Note what the person chose: `account` is the id of one, or "new", and `label`
 * and `secret` are for a new authenticator app. They get the whole time again,
 * to install one.
 */
export async function keepChoice(db, secret, choice, now = unixNow()) {
  await db
    .prepare("UPDATE signups SET choice = ?, expires_at = ? WHERE token_sha256 = ?")
    .bind(JSON.stringify(choice), now + SIGNUP_SECONDS, await sha256Text(secret))
    .run();
}

/** `{ person, choice }` again, or null when the secret is wrong or too old. */
export async function findSignup(db, secret, now = unixNow()) {
  if (!secret) return null;
  const row = await db
    .prepare("SELECT person, choice FROM signups WHERE token_sha256 = ? AND expires_at > ?")
    .bind(await sha256Text(secret), now)
    .first();
  return row && { person: JSON.parse(row.person), choice: JSON.parse(row.choice) };
}

/** False when it had ended already. */
export async function endSignup(db, secret) {
  const ended = await db.prepare("DELETE FROM signups WHERE token_sha256 = ?").bind(await sha256Text(secret)).run();
  return ended.meta.changes > 0;
}

/**
 * Let a signed-in person use one more sign-in, whatever its address and
 * whichever other accounts it opens. Returns null, or `{ error }`: "disabled"
 * when one of those is switched off, or what `accountLimit` says.
 */
export async function connectIdentity(db, userId, person, now = unixNow()) {
  if ((await accountsFor(db, person)).disabled) return { error: "disabled" };
  if (!(await addIdentity(db, userId, person, now, undefined, true))) return (await accountLimit(db, person, userId)) ?? { error: "service_full" };
  await refresh(db, userId, person, now);
  return null;
}

/** Let an address count that waited for it. False when there is no room for it, or it does not wait. */
export async function releaseEmail(db, userId, email, now = unixNow()) {
  const [released] = await db.batch([
    db
      .prepare(`DELETE FROM held_emails WHERE user_id = ?4 AND email IN (SELECT value ->> 'email' FROM json_each(?3)) AND NOT EXISTS (${FULL_EMAILS}) AND ?1 IS ?2`)
      .bind(...(await roomFor({ provider: null, subject: null }, userId, [email]))),
    db
      .prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?1, ?2, 'user.email.approve', NULL, ?3 WHERE changes() = 1")
      .bind(now, userId, `email:${await sha256Text(email)}`),
  ]);
  return released.meta.changes === 1;
}

/**
 * Make the new addresses of this sign-in wait in the accounts that have it, and
 * in `joining`, until somebody approves them there. This comes before anything
 * else that a transaction writes, because "new" means that the account does not
 * have the address. An account without any takes them at once: nobody could
 * approve them.
 */
async function holdEmails(db, person, now, joining = null) {
  return db
    .prepare(
      `WITH touched AS (SELECT user_id FROM identities WHERE provider = ?1 AND subject = ?2 AND email_sha256 IS NULL
           UNION SELECT ?4 WHERE ?4 IS NOT NULL),
         present AS (SELECT i.user_id, e.email, NULL AS hash FROM identities i JOIN identity_emails e ON e.provider = i.provider AND e.subject = i.subject
             WHERE i.user_id IN (SELECT user_id FROM touched)
           UNION SELECT user_id, NULL, email_sha256 FROM identities WHERE email_sha256 IS NOT NULL AND user_id IN (SELECT user_id FROM touched))
       INSERT INTO held_emails (user_id, email, since) SELECT t.user_id, m.value ->> 'email', ?5 FROM touched t CROSS JOIN json_each(?3) m
       WHERE EXISTS (SELECT 1 FROM present p WHERE p.user_id = t.user_id)
         AND NOT EXISTS (SELECT 1 FROM present p WHERE p.user_id = t.user_id AND (p.email = m.value ->> 'email' OR p.hash = m.value ->> 'hash'))
       ON CONFLICT DO NOTHING`,
    )
    .bind(...(await roomFor(person, joining)), now);
}

/** False when the account does not have this sign-in, because there was no room for it. `emails` are those to count, and `approved` says that all of its addresses may count there. */
async function addIdentity(db, userId, person, now, emails, approved = false) {
  const { provider, subject, login } = person;
  const has = "EXISTS (SELECT 1 FROM identities WHERE provider = ?1 AND subject = ?2 AND user_id = ?3)";
  const results = await db.batch([
    await holdEmails(db, person, now, userId),
    db
      .prepare(`INSERT INTO identities (provider, subject, user_id, login, added_at) SELECT ?1, ?2, ?4, ?5, ?6 WHERE ${HAS_ROOM} ON CONFLICT DO NOTHING`)
      .bind(...(await roomFor(person, userId, emails)), login, now),
    db
      .prepare(`INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?4, ?3, 'user.link', NULL, ?1 || ':' || ?2 WHERE ${has}`)
      .bind(provider, subject, userId, now),
    ...(approved
      ? [
          db
            .prepare(`DELETE FROM held_emails WHERE user_id = ?3 AND email IN (SELECT value FROM json_each(?4)) AND ${has}`)
            .bind(provider, subject, userId, JSON.stringify(verifiedEmails(person))),
        ]
      : []),
    ...keepEmails(db, person),
    db.prepare(`SELECT ${has} AS linked`).bind(provider, subject, userId),
  ]);
  return Boolean(results.at(-1).results[0].linked);
}

/** Keep what this sign-in says: names, the addresses, and the account it proves. */
async function refresh(db, userId, person, now) {
  const { provider, subject, login, account = null } = person;
  await db.batch([
    await holdEmails(db, person, now),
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
           ON CONFLICT (user_id, provider, subject) DO UPDATE SET account = excluded.account, expires_at = excluded.expires_at`,
        )
        .bind(userId, provider, subject, account.toLowerCase(), now + PROOF_SECONDS),
    ]),
    // An account is shown by the name of one of its sign-ins, and follows that one.
    db
      .prepare(
        `UPDATE users SET login = ?1 WHERE EXISTS (SELECT 1 FROM identities i
           WHERE i.provider = ?2 AND i.subject = ?3 AND i.user_id = users.id AND i.login = users.login)`,
      )
      .bind(login, provider, subject),
    db
      .prepare("UPDATE identities SET login = ?, email_sha256 = NULL WHERE provider = ? AND subject = ?")
      .bind(login, provider, subject),
    ...keepEmails(db, person),
  ]);
}

/**
 * Replace the addresses of a sign-in that some account has. This belongs in the
 * transaction that adds the sign-in, because the limits count these rows.
 */
const keepEmails = (db, person) => [
  db.prepare("DELETE FROM identity_emails WHERE provider = ? AND subject = ?").bind(person.provider, person.subject),
  db
    .prepare(
      `INSERT INTO identity_emails (provider, subject, email, is_main) SELECT ?1, ?2, value, CASE WHEN value IS ?4 THEN 1 ELSE 0 END FROM json_each(?3)
       WHERE EXISTS (SELECT 1 FROM identities WHERE provider = ?1 AND subject = ?2)`,
    )
    .bind(person.provider, person.subject, JSON.stringify(verifiedEmails(person)), person.email && person.emailVerified ? plain(person.email) : null),
];

/**
 * How this person can sign in, each with its addresses. `emails` is empty when
 * the service has verified none, and for an old sign-in until the next one.
 * Those with `held` wait for their approval.
 */
export async function identitiesOf(db, userId) {
  const { results } = await db
    .prepare(
      `SELECT provider, login, added_at,
         (SELECT json_group_array(json_object('email', email, 'main', is_main,
             'held', EXISTS (SELECT 1 FROM held_emails h WHERE h.user_id = i.user_id AND h.email = e.email)) ORDER BY is_main DESC, email) FROM identity_emails e
          WHERE e.provider = i.provider AND e.subject = i.subject) AS emails
       FROM identities i WHERE user_id = ? ORDER BY added_at, rowid`,
    )
    .bind(userId)
    .all();
  return results.map(({ emails, ...row }) => ({ ...row, emails: JSON.parse(emails ?? "[]") }));
}

/**
 * Add to each of these accounts, as `emails`, which of this person's addresses
 * it has. Nobody has given a code yet, so this is all they learn about it:
 * whoever controls one address of an account must not see its others, nor its
 * organizations and packages.
 */
export async function describeAccounts(db, accounts, person) {
  const mine = verifiedEmails(person);
  const hashed = await Promise.all(mine.map(async (email) => ({ email, hash: await sha256Text(email) })));
  const { results } = await db
    .prepare(
      `SELECT DISTINCT i.user_id, m.value ->> 'email' AS email FROM identities i CROSS JOIN json_each(?1) m
       WHERE i.user_id IN (SELECT value FROM json_each(?2)) AND (i.email_sha256 = m.value ->> 'hash'
         OR EXISTS (SELECT 1 FROM identity_emails e WHERE e.provider = i.provider AND e.subject = i.subject AND e.email = m.value ->> 'email')
           AND NOT EXISTS (SELECT 1 FROM held_emails h WHERE h.user_id = i.user_id AND h.email = m.value ->> 'email'))`,
    )
    .bind(JSON.stringify(hashed), JSON.stringify(accounts.map(({ id }) => id)))
    .all();
  const has = (id, email) => results.some((row) => row.user_id === id && row.email === email);
  // An account that this sign-in has opened before is theirs, also by an address that still waits there.
  return accounts.map((account) => ({ ...account, emails: mine.filter((email) => account.own || has(account.id, email)) }));
}

export async function setAvatar(db, userId, avatar) {
  await db.prepare("UPDATE users SET avatar = ? WHERE id = ?").bind(avatar, userId).run();
}

/** What `sessions.second_factor` says: how the person showed who they are. */
export const WITH_CODE = 1;
export const WITH_PASSKEY = 2;

/** Only for somebody who has just given a code (`second-factor.js`) or used a passkey (`passkeys.js`). */
export async function createSession(db, userId, factor = WITH_CODE, now = unixNow()) {
  const secret = randomSecret();
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    db
      .prepare("INSERT INTO sessions (token_sha256, user_id, created_at, expires_at, second_factor) VALUES (?, ?, ?, ?, ?)")
      .bind(await sha256Text(secret), userId, now, now + SESSION_SECONDS, factor),
  ]);
  return secret;
}

export async function sessionUser(db, secret, now = unixNow()) {
  if (!secret) return null;
  return db
    .prepare(
      `SELECT u.id, coalesce(u.username, u.login) AS login, u.username, u.username_changed_at, u.avatar FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_sha256 = ? AND s.expires_at > ? AND s.second_factor > 0 AND u.disabled_at IS NULL`,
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
  const granted = chosenScopes(scopes);
  if (!granted) return { error: "invalid_scope" };
  if (org !== null && granted.includes("orgs:create")) return { error: "claim_needs_all_orgs" };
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
  return row && { ...row, scopes: scopesOf(row.scopes) };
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

/** Whether this token may change packages in `org`. Every role may. */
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
        `INSERT INTO account_proofs (user_id, provider, subject, account, expires_at)
         SELECT ?1, ?2, value ->> 'id', value ->> 'account', ?4 FROM json_each(?3) WHERE true
         ON CONFLICT (user_id, provider, subject) DO UPDATE SET account = excluded.account, expires_at = excluded.expires_at`,
      )
      .bind(userId, provider, owned, now + PROOF_SECONDS),
  ]);
}

/**
 * Remember that this person controls a domain: acme.com counts as one of two
 * proofs for `acme`, where others may hold the same name under another ending,
 * and alone for `com.acme`.
 */
export async function saveDomainProof(db, userId, { domain, name }, now = unixNow()) {
  await db
    .prepare(
      `INSERT INTO account_proofs (user_id, provider, subject, account, expires_at)
       VALUES (?1, 'dns', ?2, ?3, ?5), (?1, 'domain', ?2, ?4, ?5)
       ON CONFLICT (user_id, provider, subject) DO UPDATE SET account = excluded.account, expires_at = excluded.expires_at`,
    )
    .bind(userId, domain, name, reversed(domain), now + PROOF_SECONDS)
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
 * SQL for the fresh proof that an org name belongs to `user`, as `proof` in the
 * form of `orgs.verified_by`. No row means no proof. The arguments are SQL;
 * `key` is the org's collision key.
 *
 * `com.acme` takes its domain, `dns:acme.com`, and nothing else: accounts on
 * some hosts can have a dot in their name, and say nothing about a domain.
 * `acme` takes two, such as `github:123 dns:acme.org` or `github:123 gitlab:456`.
 * A domain is preferred, and two domains do not count: foo.com and foo.xyz say
 * nothing about `foo`.
 * Claims and transfers both decide by this.
 */
export const provenBy = (user, key, now) =>
  `SELECT 'dns:' || d.subject AS proof FROM account_proofs d
   WHERE d.user_id = ${user} AND d.provider = 'domain' AND d.account = ${key} AND d.expires_at > ${now}
   UNION ALL SELECT proof FROM (SELECT a.provider || ':' || a.subject || ' ' || b.provider || ':' || b.subject AS proof
   FROM account_proofs a JOIN account_proofs b ON b.user_id = a.user_id AND b.account = a.account AND b.provider <> a.provider
   WHERE a.user_id = ${user} AND a.account = ${key} AND instr(a.account, '.') = 0
     AND a.provider IN ('github', 'gitlab', 'bitbucket') AND a.expires_at > ${now}
     AND b.provider IN ('dns', 'github', 'gitlab', 'bitbucket') AND b.expires_at > ${now}
   ORDER BY b.provider <> 'dns', a.provider <> 'github', a.provider, b.provider, b.subject LIMIT 1)`;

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
 * `com.foo` takes the domain foo.com alone, because the name says exactly that.
 * So `foo` being reserved or taken does not matter for it. But if somebody had
 * `foo` before `.foo` became a domain ending, nobody gets `foo.shop`:
 * `@foo.shop.http` is a package of theirs, and `foo.shop.net.http` would pass
 * for another one.
 *
 * `hasPackages(org)` reports packages that predate accounts. Such an org has a
 * real owner whom D1 does not know, so a stranger must not be able to take it.
 */
export async function claimOrg(db, userId, org, hasPackages, now = unixNow()) {
  if (!isOrg(org)) return { error: "invalid_org" };
  const key = collisionKey(org);
  const domain = isDomainOrg(org);
  if (!domain && isReservedOrg(key)) return { error: "org_reserved" };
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
  if (domain) {
    const ending = await db.prepare("SELECT slug FROM orgs WHERE collision_key = ?").bind(org.split(".")[0]).first();
    if (ending) return { error: "ending_taken", slug: ending.slug };
  }
  // The table has names without `-`, so `red-hat` is as reserved as `redhat`.
  const reserved = db.prepare("SELECT 1 FROM reserved_orgs WHERE name = ?").bind(key.replaceAll("-", ""));
  if (await reserved.first()) return { error: "org_reserved" };
  if (await hasPackages(org)) return { error: "org_has_packages" };
  // Checked again by the insert, which has the last word.
  const proven = await db.prepare(provenBy("?1", "?2", "?3")).bind(userId, key, now).first();
  if (!proven) return { error: domain ? "domain_unproven" : "org_unproven" };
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

/** SQL: this person is below all of `limits`, with all their accounts together. ?1 is one account and ?2 the time. */
const isBelow = (limits, table, user, at) =>
  limits.map(([most, seconds]) => `(SELECT count(*) FROM ${table} WHERE ${user} IN (${samePerson("?1")}) AND ${at} > ?2 - ${seconds}) < ${most}`).join(" AND ");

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
           AND (SELECT coalesce(sum(size), 0) FROM uploads WHERE user_id IN (${samePerson("?1")}) AND at > ?2 - ${DAY}) + ?4 <= ${MAX_DAILY_BYTES}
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
      db.prepare(`SELECT at FROM uploads WHERE user_id IN (${samePerson("?1")}) ORDER BY at DESC LIMIT 1 OFFSET ?2`).bind(userId, most - 1)),
    ...NEW_PACKAGE_LIMITS.map(([most]) =>
      db.prepare(`SELECT created_at AS at FROM packages WHERE created_by IN (${samePerson("?1")}) ORDER BY created_at DESC LIMIT 1 OFFSET ?2`).bind(userId, most - 1)),
    // The newest upload that leaves no room for this one, together with those after it.
    db
      .prepare(
        `SELECT max(at) AS at FROM (SELECT at, sum(size) OVER (ORDER BY at DESC, id) AS used FROM uploads WHERE user_id IN (${samePerson("?1")}) AND at > ?2)
         WHERE used + ?3 > ${MAX_DAILY_BYTES}`,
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
 *
 * Returns whether the version is recorded now. It is not if the org changed
 * hands or the package moved since `record` was made, which happens to a
 * publish that lost its lock (org-lock.js). `orgs.id` is another one for each
 * holder. `isRepair` is for a version that was stored in time: it skips this.
 */
export async function recordVersion(db, { org, name, version }, metadata, record, { isRepair = false } = {}) {
  const received = Math.floor(Date.parse(record.receivedAt) / 1000);
  const isRecorded = "EXISTS (SELECT 1 FROM versions WHERE org = ?1 AND name = ?2 AND version = ?3)";
  const inTime = `(?4 = 1 OR (EXISTS (SELECT 1 FROM orgs WHERE slug = ?1 AND id IS ?5)
    AND NOT EXISTS (SELECT 1 FROM packages WHERE org = ?1 AND name = ?2 AND moved_to_org IS NOT NULL)))`;
  const first = [org, name, version, isRepair ? 1 : 0, record.orgId ?? null];
  // The version row goes after the two others, so they still see whether it is
  // new. The batch is one transaction.
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, org, subject)
         SELECT ?6, ?7, 'version.publish', ?1, ?2 || '@' || ?3 WHERE NOT ${isRecorded} AND ${inTime}`,
      )
      .bind(...first, received, record.userId ?? "operator"),
    db
      .prepare(
        `UPDATE packages SET description = ?6, repo_url = ?7, updated_at = ?8, hosts = ?9
         WHERE org = ?1 AND name = ?2 AND NOT ${isRecorded} AND ${inTime}`,
      )
      .bind(...first, metadata.package?.description ?? null, metadata.package?.repo_url ?? null, received, sourceHosts(metadata.package?.repo_url, metadata.mirrors).join(" ")),
    db
      .prepare(
        `INSERT INTO versions (org, name, version, sha256, size, org_id, repo_check, repo_id,
           published_by, token_id, received_at, yanked)
         SELECT ?1, ?2, ?3, ?6, ?7, ?5, ?8, ?9, ?10, ?11, ?12, ?13 WHERE ${inTime} ON CONFLICT DO NOTHING`,
      )
      .bind(
        ...first, metadata.sha256, metadata.size, record.repoCheck ?? "none",
        record.repoId === undefined ? null : Number(record.repoId), record.userId ?? null, record.tokenId ?? null, received,
        // A repair must not bring back a version that was withdrawn.
        metadata.yanked === true ? 1 : 0,
      ),
    db.prepare(`SELECT ${isRecorded} AS recorded`).bind(org, name, version),
  ]);
  return results.at(-1).results[0].recorded === 1;
}

/** For each `{ org, name }`, the versions that an installer may choose for a range. One query, however many. */
export async function installableVersions(db, packages) {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT v.org, v.name, v.version FROM json_each(?) AS wanted
       JOIN versions v ON v.org = wanted.value ->> 'org' AND v.name = wanted.value ->> 'name'
       WHERE v.yanked = 0 AND v.removed_at IS NULL`,
    )
    .bind(JSON.stringify(packages.map(({ org, name }) => ({ org, name }))))
    .all();
  const found = Map.groupBy(results, ({ org, name }) => `${org}/${name}`);
  return packages.map(({ org, name }) => (found.get(`${org}/${name}`) ?? []).map(({ version }) => version));
}

/** Whether anything was ever published under this name. A name alone can be left over from an upload that failed. */
export async function hasVersions(db, { org, name }) {
  return (await db.prepare("SELECT 1 FROM versions WHERE org = ? AND name = ? LIMIT 1").bind(org, name).first()) !== null;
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

/** `holder` is the org's id when this person was let in. Returns false, and changes nothing, if it is another one now. */
export async function recordYank(db, principal, { org, name, version }, yanked, holder, now = unixNow()) {
  const sameHolder = "(SELECT id FROM orgs WHERE slug = ?1) IS ?2";
  const results = await db.batch([
    db
      .prepare(`UPDATE versions SET yanked = ?5 WHERE org = ?1 AND name = ?3 AND version = ?4 AND ${sameHolder}`)
      .bind(org, holder, name, version, yanked ? 1 : 0),
    db
      .prepare(`INSERT INTO audit_log (at, actor, action, org, subject) SELECT ?3, ?4, ?5, ?1, ?6 WHERE ${sameHolder}`)
      .bind(org, holder, now, principal.userId ?? "operator", yanked ? "version.yank" : "version.unyank", `${name}@${version}`),
  ]);
  return results[1].meta.changes === 1;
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

/** Packages with at least one version whose org lets them be found, optionally matching `query`: first by their whole name, then by a part of it, then by their description. The newest come first in each. */
export async function searchPackages(db, query, limit, offset = 0) {
  // Not LIKE: D1 refuses a pattern of more than 50 bytes, and a question is often longer.
  const wanted = query.replace(/^@/, "").replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const named = "(instr(p.org || '/' || p.name, ?1) > 0 OR instr(p.org || '.' || p.name, ?1) > 0)";
  const where = `EXISTS (SELECT 1 FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0 AND v.removed_at IS NULL)
    AND ${packagesFindable("p.org")} AND (${named} OR instr(lower(p.description), ?1) > 0)`;
  const [items, total] = await db.batch([
    db
      .prepare(
        `SELECT p.org, p.name, p.description,
           (SELECT v.version FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0
              AND v.removed_at IS NULL ORDER BY v.received_at DESC, v.rowid DESC LIMIT 1) AS latest
         FROM packages p WHERE ${where}
         ORDER BY ?1 IN (p.name, p.org || '/' || p.name, p.org || '.' || p.name) DESC, ${named} DESC, p.updated_at DESC, p.org, p.name LIMIT ?2 OFFSET ?3`,
      )
      .bind(wanted, limit, offset),
    db.prepare(`SELECT count(*) AS n FROM packages p WHERE ${where}`).bind(wanted),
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
        `SELECT m.org, m.role, o.verified_by, ${contactEmail()} AS contact_email FROM org_members m JOIN orgs o ON o.slug = m.org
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
  return { orgs: orgs.results, tokens: tokens.results.map((token) => ({ ...token, scopes: scopesOf(token.scopes) })) };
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

/** SQL for a list of orgs with a package to install, for somebody who is signed in or not. How many packages there are is as hidden as their names. */
export const orgsSeen = (signedIn) => `SELECT o.slug, o.verified_by IS NOT NULL AS verified, iif(o.show_packages = 1, count(*), NULL) AS packages,
    iif(o.show_packages = 1, max(p.updated_at), NULL) AS updated_at, ${publicContact(signedIn)}
  FROM packages p JOIN orgs o ON o.slug = p.org WHERE o.find_org = 1 AND EXISTS (SELECT 1 ${AVAILABLE})`;

/** The orgs that have a package to install and can be found, by name. */
export async function publicOrgs(db, offset = 0, signedIn = false) {
  const { results } = await db
    .prepare(`${orgsSeen(signedIn)} GROUP BY o.slug ORDER BY o.slug LIMIT ? OFFSET ?`)
    .bind(PACKAGES_PER_PAGE + 1, offset)
    .all();
  const { items, more } = onePage(results);
  return { items: items.filter(({ slug }) => !isOtherRegistryName(slug)), more };
}

/** What anybody may see of an org, or null while it has no package to install or shows nothing. `packages` is null when it does not list them. */
export async function publicOrg(db, org, offset = 0, signedIn = false) {
  if (isOtherRegistryName(org)) return null;
  const [found, packages] = await db.batch([
    db
      .prepare(`SELECT o.slug, o.verified_by IS NOT NULL AS verified, o.show_packages, ${publicContact(signedIn)} FROM orgs o WHERE o.slug = ? AND ${hasPage()}`)
      .bind(org),
    db
      .prepare(
        `SELECT p.org, p.name, p.description, p.updated_at, (SELECT count(*) ${AVAILABLE}) AS versions FROM packages p
         WHERE p.org = ? AND EXISTS (SELECT 1 ${AVAILABLE}) ORDER BY p.updated_at DESC, p.name LIMIT ? OFFSET ?`,
      )
      .bind(org, PACKAGES_PER_PAGE + 1, offset),
  ]);
  if (found.results.length !== 1 || packages.results.length === 0) return null;
  const { show_packages: listed, ...row } = found.results[0];
  return { ...row, packages: listed === 1 ? onePage(packages.results) : null };
}

/** SQL: 1 when package `p` has moved and a version can be installed under its new name. */
export const MOVE_READY = `EXISTS (SELECT 1 FROM versions v
  WHERE v.org = p.moved_to_org AND v.name = p.moved_to_name AND v.yanked = 0 AND v.removed_at IS NULL)`;

/** What anybody may see of a package with its last 200 versions, or null when none can be installed. */
export async function publicPackage(db, org, name) {
  if (isOtherRegistryName(org)) return null;
  const [found, versions] = await db.batch([
    db.prepare(`SELECT p.description, p.repo_url, p.moved_to_org, p.moved_to_name, ${MOVE_READY} AS move_ready, ${hasPage()} AS org_page FROM packages p JOIN orgs o ON o.slug = p.org WHERE p.org = ? AND p.name = ?`).bind(org, name),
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

/** Where the archive of a version is, or null unless anybody can install it. */
export async function publicVersion(db, org, name, version) {
  if (isOtherRegistryName(org)) return null;
  return db
    .prepare("SELECT sha256, size FROM versions WHERE org = ? AND name = ? AND version = ? AND yanked = 0 AND removed_at IS NULL")
    .bind(org, name, version)
    .first();
}

/** One package with its last 200 versions, or null unless this person belongs to its org. */
export async function packageOfUser(db, userId, org, name) {
  const [found, versions] = await db.batch([
    db
      .prepare(
        `SELECT p.org, p.name, p.description, p.repo_url, p.moved_to_org, p.moved_to_name, ${MOVE_READY} AS move_ready, m.role,
           (SELECT id FROM package_moves WHERE org = p.org AND name = p.name AND ended_at IS NULL) AS move_id
         FROM packages p JOIN org_members m ON m.org = p.org
         WHERE m.user_id = ? AND p.org = ? AND p.name = ?`,
      )
      .bind(userId, org, name),
    db
      .prepare(
        `SELECT v.version, v.size, v.received_at, v.yanked, coalesce(u.username, u.login) AS publisher
         FROM versions v JOIN org_members m ON m.org = v.org LEFT JOIN users u ON u.id = v.published_by
         WHERE m.user_id = ? AND v.org = ? AND v.name = ? AND v.removed_at IS NULL
         ORDER BY v.received_at DESC, v.rowid DESC LIMIT 200`,
      )
      .bind(userId, org, name),
  ]);
  return found.results.length === 1 ? { ...found.results[0], versions: versions.results } : null;
}

/** An org with its packages and latest changes, or null unless this person belongs to it. */
export async function orgOfUser(db, userId, org, offset = 0) {
  const belongs = "EXISTS (SELECT 1 FROM org_members WHERE org = ?1 AND user_id = ?2)";
  const [found, activity, packages] = await db.batch([
    db.prepare(`SELECT o.slug, o.id, o.verified_by, ${contactEmail()} AS contact_email, o.contact_links, ${SEEN.map((one) => `o.${one}`).join(", ")} FROM orgs o WHERE o.slug = ?1 AND ${belongs}`).bind(org, userId),
    db
      .prepare(
        `SELECT a.at, a.action, a.subject, coalesce(u.username, u.login, a.actor) AS actor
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
  return { ...found.results[0], activity: activity.results, packages: onePage(packages.results) };
}
