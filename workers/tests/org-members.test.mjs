import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { after, before, beforeEach } from "node:test";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import {
  acceptInvite, cancelInvite, changeRole, declineInvite, invite, INVITE_LIMITS, INVITE_SECONDS, invitesTo, inviteTo, membersOf, removeMember,
} from "../shared/org-members.js";
import { createToken, MAX_ORGS_PER_USER, mayWrite, tokenPrincipal } from "../shared/registry-db.js";
import { chosenScopes, scopesOf, TOKEN_SCOPES } from "../shared/token-scopes.js";

// The rules with a real D1. The pages and routes around them are in accounts.test.mjs.

const T0 = 1_800_000_000;
let mf;
let db;
let count = 0;
let org;
let ana;

const run = (sql, ...values) => db.prepare(sql).bind(...values).run();
const statementsOf = (file) =>
  readFileSync(new URL(`../registry-db/migrations/${file}`, import.meta.url), "utf8").replace(/--.*$/gm, "").split(";").filter((part) => part.trim());
const migrations = readdirSync(new URL("../registry-db/migrations/", import.meta.url)).sort();
const migrate = async (target, files) => {
  for (const file of files) for (const statement of statementsOf(file)) await target.prepare(statement).run();
};

/** Somebody with a GitHub account and one verified address. */
async function user(name) {
  const id = `${name}-${count}`;
  await run("INSERT INTO users (id, login, username, created_at) VALUES (?1, ?1, ?1, 1)", id);
  await run("INSERT INTO identities (provider, subject, user_id, login) VALUES ('github', ?1, ?1, ?1)", id);
  await run("INSERT INTO identity_emails (provider, subject, email, is_main) VALUES ('github', ?1, ?2, 1)", id, emailOf(id));
  return id;
}
const emailOf = (id) => `${id}@x.test`;

async function newOrg(slug, owner) {
  await run("INSERT INTO orgs (slug, id, collision_key, created_at, verified_by) VALUES (?1, 'id-' || ?1, ?1, 1, 'dns:x')", slug);
  await run("INSERT INTO org_members VALUES (?, ?, 'owner')", slug, owner);
  return slug;
}

/** Somebody new who has accepted an invitation, and then got this role. */
async function joined(name, role = "member") {
  const id = await user(name);
  const { id: invited } = await invite(db, ana, org, { email: emailOf(id) }, T0);
  assert.deepEqual(await acceptInvite(db, id, invited, T0), { org });
  assert.equal(await changeRole(db, ana, org, id, role, T0), null);
  return id;
}
const roles = async () => Object.fromEntries((await db.prepare("SELECT user_id, role FROM org_members WHERE org = ?").bind(org).all()).results.map((row) => [row.user_id.split("-")[0], row.role]));

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.ERROR), modules: true, script: "export default {}", compatibilityDate: "2026-08-28", d1Databases: { DB: "registry", OLD: "old" },
    }),
  );
  db = await mf.getD1Database("DB");
  await migrate(db, migrations);
});
after(() => mf?.dispose());

beforeEach(async () => {
  count += 1;
  await run("DELETE FROM org_invites");
  ana = await user("ana");
  org = await newOrg(`team-${count}`, ana);
});

test("who belonged to an org before there were three roles still does", async () => {
  const old = await mf.getD1Database("OLD");
  const at = migrations.indexOf("0022_org_roles.sql");
  await migrate(old, migrations.slice(0, at));
  await old.batch([
    old.prepare("INSERT INTO users (id, login, created_at) VALUES ('u1', 'a', 1), ('u2', 'b', 1)"),
    old.prepare("INSERT INTO orgs (slug, id, collision_key, created_at) VALUES ('acme', 'o1', 'acme', 1)"),
    old.prepare("INSERT INTO org_members VALUES ('acme', 'u1', 'owner'), ('acme', 'u2', 'publisher')"),
  ]);
  await migrate(old, migrations.slice(at));
  assert.deepEqual((await old.prepare("SELECT user_id, role FROM org_members ORDER BY user_id").all()).results, [{ user_id: "u1", role: "owner" }, { user_id: "u2", role: "member" }]);
  await assert.rejects(old.prepare("INSERT INTO org_members VALUES ('nobody', 'u1', 'owner')").run(), /FOREIGN KEY/);
});

test("somebody joins only by accepting, with the address that was invited, and once", async () => {
  const [bob, eve] = [await user("bob"), await user("eve")];
  const made = await invite(db, ana, org, { email: ` ${emailOf(bob).toUpperCase()} ` }, T0);
  assert.deepEqual([made.email, made.role], [emailOf(bob), "member"], "a member unless it says admin");
  assert.deepEqual(await roles(), { ana: "owner" });
  assert.deepEqual(await invitesTo(db, bob, T0), [{ id: made.id, org, role: "member" }]);
  assert.deepEqual(await invitesTo(db, eve, T0), []);
  assert.equal(await inviteTo(db, eve, made.id, T0), null);
  assert.deepEqual(await acceptInvite(db, eve, made.id, T0), { error: "no_such_invite" });
  assert.equal(await declineInvite(db, eve, made.id, T0), false);

  // An address that waits for its approval does not count yet.
  await run("INSERT INTO identity_emails (provider, subject, email, is_main) VALUES ('github', ?, ?, 0)", eve, emailOf(bob));
  await run("INSERT INTO held_emails VALUES (?, ?, 1)", eve, emailOf(bob));
  assert.deepEqual(await acceptInvite(db, eve, made.id, T0), { error: "no_such_invite" });

  const answers = await Promise.all([acceptInvite(db, bob, made.id, T0), acceptInvite(db, bob, made.id, T0)]);
  assert.equal(answers.filter((answer) => answer.org === org).length, 1);
  assert.deepEqual(await roles(), { ana: "owner", bob: "member" });
  assert.deepEqual(await invitesTo(db, bob, T0), []);
  const { results } = await db.prepare("SELECT action, subject FROM audit_log WHERE org = ? ORDER BY seq").bind(org).all();
  assert.deepEqual(results, [{ action: "member.invite", subject: "member" }, { action: "member.join", subject: "member" }], "the log has no address");
});

test("an invitation ends after a week, when it is taken back, and when whoever made it may not any more", async () => {
  const bob = await user("bob");
  const ask = (from = ana) => invite(db, from, org, { email: emailOf(bob) }, T0);
  const first = await ask();
  assert.deepEqual(await ask(), { error: "already_invited" });
  assert.deepEqual(await acceptInvite(db, bob, first.id, T0 + INVITE_SECONDS), { error: "no_such_invite" });
  assert.equal(await cancelInvite(db, ana, org, first.id, T0), null);
  assert.deepEqual(await acceptInvite(db, bob, first.id, T0), { error: "no_such_invite" });

  const second = await ask();
  assert.equal(await declineInvite(db, bob, second.id, T0), true);
  assert.deepEqual(await acceptInvite(db, bob, second.id, T0), { error: "no_such_invite" });

  const cy = await joined("cy", "admin");
  const third = await ask(cy);
  assert.equal(await changeRole(db, ana, org, cy, "member", T0), null);
  assert.deepEqual(await acceptInvite(db, bob, third.id, T0), { error: "no_such_invite" });
  assert.deepEqual((await membersOf(db, ana, org, T0)).invites, []);
  const fourth = await ask();
  assert.ok(fourth.id, "one that nobody can accept does not stand in the way");
  await run("UPDATE orgs SET id = 'next-holder' WHERE slug = ?", org);
  assert.deepEqual(await acceptInvite(db, bob, fourth.id, T0), { error: "no_such_invite" }, "the org has changed hands");
});

test("each role can do only its part", async () => {
  const [ada, max, mia] = [await joined("ada", "admin"), await joined("max"), await joined("mia")];
  const second = await joined("second", "admin");
  const outsider = await user("outsider");
  const asks = async (who, role) => (await invite(db, who, org, { email: `new-${role}-${who}@x.test`, role }, T0)).error ?? "ok";
  assert.deepEqual([await asks(ana, "admin"), await asks(ana, "member"), await asks(ana, "owner")], ["ok", "ok", "invalid_role"]);
  assert.deepEqual([await asks(ada, "admin"), await asks(ada, "member")], ["role_too_low", "ok"]);
  assert.deepEqual([await asks(max, "member"), await asks(outsider, "member")], ["role_too_low", "not_an_org_member"]);
  const { id: forAdmin } = (await membersOf(db, ada, org, T0)).invites.find(({ role }) => role === "admin");
  assert.equal(await cancelInvite(db, ada, org, forAdmin, T0), "role_too_low");
  assert.deepEqual((await membersOf(db, max, org, T0)).invites, [], "members do not see addresses");
  assert.equal(await membersOf(db, outsider, org, T0), null);

  for (const [who, target, role, answer] of [
    [ada, max, "admin", "role_too_low"], [ada, ada, "owner", "role_too_low"], [max, max, "admin", "role_too_low"],
    [outsider, max, "admin", "not_an_org_member"], [ana, outsider, "admin", "no_such_member"], [ana, max, "boss", "invalid_role"],
  ]) assert.equal(await changeRole(db, who, org, target, role, T0), answer, `${who} makes ${target} ${role}`);
  for (const [who, target, answer] of [
    [ada, second, "role_too_low"], [ada, ana, "role_too_low"], [max, mia, "role_too_low"], [outsider, mia, "not_an_org_member"],
    [ada, mia, null], [ana, second, null], [max, max, null],
  ]) assert.equal(await removeMember(db, who, org, target, T0), answer, `${who} removes ${target}`);
  assert.deepEqual(await roles(), { ana: "owner", ada: "admin" });
});

test("an org has as many owners as it likes, and always one", async () => {
  const others = [];
  for (let n = 0; n < 7; n += 1) others.push(await joined(`o${n}`, "owner"));
  assert.equal(Object.values(await roles()).filter((role) => role === "owner").length, 8);

  // All of them leave at once: one has to stay.
  const left = await Promise.all([ana, ...others].map((one) => removeMember(db, one, org, one, T0)));
  assert.equal(left.filter((error) => error === "last_owner").length, 1);
  const [last] = (await db.prepare("SELECT user_id FROM org_members WHERE org = ?").bind(org).all()).results;
  assert.equal(await changeRole(db, last.user_id, org, last.user_id, "member", T0), "last_owner");

  // One whose account is switched off does not count.
  await run("INSERT INTO org_members VALUES (?, ?, 'owner')", org, others.find((one) => one !== last.user_id));
  await run("UPDATE users SET disabled_at = 1 WHERE id = ?", others.find((one) => one !== last.user_id));
  assert.equal(await removeMember(db, last.user_id, org, last.user_id, T0), "last_owner");
});

test("nobody gets more orgs by being made an owner than they may claim", async () => {
  const bob = await joined("bob");
  for (let n = 0; n < MAX_ORGS_PER_USER; n += 1) await newOrg(`full-${count}-${n}`, bob);
  assert.equal(await changeRole(db, ana, org, bob, "owner", T0), "too_many_orgs");
  assert.equal(await changeRole(db, ana, org, bob, "admin", T0), null, "any number of the other roles");
});

test("whoever is removed cannot use their tokens there, also after coming back", async () => {
  const bob = await joined("bob");
  const make = async (only) => (await createToken(db, bob, { name: "t", org: only, days: 90, scopes: ["packages:publish"] }, T0)).secret;
  const [here, all] = [await make(org), await make(null)];
  assert.equal(await mayWrite(db, await tokenPrincipal(db, here, T0), org), true);
  assert.equal(await removeMember(db, ana, org, bob, T0), null);
  assert.equal(await tokenPrincipal(db, here, T0), null);
  assert.equal(await mayWrite(db, await tokenPrincipal(db, all, T0), org), false);
  const again = await invite(db, ana, org, { email: emailOf(bob) }, T0);
  assert.deepEqual(await acceptInvite(db, bob, again.id, T0), { org });
  assert.equal(await tokenPrincipal(db, here, T0), null, "still revoked");
});

test("invitations cannot be used to flood somebody", async () => {
  const sent = [];
  for (let n = 0; n <= INVITE_LIMITS.person; n += 1) sent.push((await invite(db, ana, org, { email: `p${n}@x.test` }, T0)).error ?? "ok");
  assert.deepEqual([sent.filter((one) => one === "ok").length, sent.at(-1)], [INVITE_LIMITS.person, "too_many_invites"]);
  await run("DELETE FROM org_invites");
  const repeated = [];
  for (let n = 0; n <= INVITE_LIMITS.address; n += 1) {
    const made = await invite(db, ana, org, { email: "one@x.test" }, T0);
    repeated.push(made.error ?? "ok");
    if (made.id) await cancelInvite(db, ana, org, made.id, T0);
  }
  assert.deepEqual([repeated.filter((one) => one === "ok").length, repeated.at(-1)], [INVITE_LIMITS.address, "too_many_invites"], "taking it back does not help");
  assert.ok((await invite(db, ana, org, { email: "one@x.test" }, T0 + 86401)).id, "the next day");
  for (const email of ["", "nobody", "a@b", "a b@x.test", "a@x.test\nbcc: c@x.test", null]) assert.deepEqual(await invite(db, ana, org, { email }, T0), { error: "invalid_email" });
});

test("older names of permissions still mean what they did", () => {
  assert.deepEqual(scopesOf("upload yank claim read"), ["packages:create", "packages:publish", "packages:modify", "orgs:create", "mcp:read"]);
  assert.deepEqual(scopesOf("mcp:write packages:modify"), ["packages:modify", "mcp:write"]);
  assert.deepEqual(chosenScopes([...TOKEN_SCOPES].reverse()), TOKEN_SCOPES);
  for (const wrong of [null, "upload", [], ["admin"], ["mcp:read", "mcp:read"], ["toString"], [7]]) assert.equal(chosenScopes(wrong), null, JSON.stringify(wrong));
});
