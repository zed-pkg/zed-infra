import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { after, before, beforeEach } from "node:test";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import { APPROVE_SECONDS, MAX_DAILY_STARTS, WAIT_SECONDS } from "../shared/org-transfers.js";
import { approveMove, endMove, finishMoves, movedTo as whereNow, moveFor, moveNotices, ownsPackage, reopenPackage, startMove } from "../shared/package-moves.js";
import { createAccount } from "../shared/registry-db.js";

// The real SQL on a real D1. Each test gets its own people and its own orgs:
// Ana owns `a` and `a2`, and Bo owns `b`.

const T0 = 1_800_000_000;
let mf;
let db;
let count = 0;
let ana;
let bo;
let a;
let a2;
let b;

const run = (sql, ...values) => db.prepare(sql).bind(...values).run();
const first = (sql, ...values) => db.prepare(sql).bind(...values).first();
const all = async (sql, ...values) => (await db.prepare(sql).bind(...values).all()).results;
const person = async (n) => {
  const login = `p-${count}-${n}`;
  return (await createAccount(db, { provider: "github", subject: `${count}${n}`, login, account: login, email: `${login}@x.test`, emailVerified: true }, null, T0)).userId;
};
async function ownedOrg(slug, owner) {
  await run("INSERT INTO orgs (slug, id, collision_key, created_at) VALUES (?1, 'id-' || ?1, ?1, 1)", slug);
  await run("INSERT INTO org_members (org, user_id, role) VALUES (?, ?, 'owner')", slug, owner);
  return slug;
}
const addPackage = (org, name) =>
  run("INSERT INTO packages (org, name, collision_key, description, created_at, updated_at) VALUES (?1, ?2, replace(?2, '_', '-'), 'about', 1, 1)", org, name);
async function publish(org, name) {
  await addPackage(org, name);
  await run("INSERT INTO versions VALUES (?, ?, '1.0.0', 'aa', 3, 'x', 'none', NULL, NULL, NULL, 5, 0, NULL)", org, name);
}
const outcome = async (id) => (await first("SELECT outcome, ended_at FROM package_moves WHERE id = ?", id)).outcome;
const start = (to, now = T0, name = "net.http") => startMove(db, ana, { org: a, name }, to, now);
const http = (org) => ({ org, name: "net.http" });
/** The lock has its own tests. */
const unlocked = (_org, work) => work();
const movedTo = async (...at) => (await whereNow(...at))?.name ?? null;
const finish = (now) => finishMoves(db, unlocked, now);

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.ERROR),
      modules: true,
      script: "export default {}",
      compatibilityDate: "2026-08-28",
      d1Databases: { DB: "registry" },
    }),
  );
  db = await mf.getD1Database("DB");
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await db.prepare(statement).run();
  }
});

after(() => mf?.dispose());

beforeEach(async () => {
  count += 1;
  [ana, bo] = [await person(1), await person(2)];
  [a, a2, b] = [await ownedOrg(`a-${count}`, ana), await ownedOrg(`a2-${count}`, ana), await ownedOrg(`b-${count}`, bo)];
  await publish(a, "net.http");
});

test("between two orgs of one person it moves at once", async () => {
  const { id } = await start({ org: a2, name: "web.http_cli" });
  assert.equal(await outcome(id), "done");
  assert.equal(await movedTo(db, a, "net.http"), `@${a2}.web.http_cli`);
  assert.equal(await movedTo(db, a2, "web.http_cli"), null);
  const created = await first("SELECT * FROM packages WHERE org = ?", a2);
  assert.deepEqual([created.name, created.collision_key, created.description, created.created_by], ["web.http_cli", "web.http-cli", "about", null]);
  assert.equal((await first("SELECT count(*) AS n FROM versions WHERE org = ?", a)).n, 1, "the versions stay");
  assert.deepEqual(await all("SELECT org, action, actor, subject FROM audit_log WHERE org IN (?, ?) ORDER BY seq", a, a2), [
    { org: a, action: "package.move.done", actor: ana, subject: `net.http to ${a2}/web.http_cli` },
    { org: a2, action: "package.move.received", actor: ana, subject: `web.http_cli from ${a}/net.http` },
  ]);
  assert.equal((await start(http(b))).error, "already_moved");
});

test("a package can get another name in the same org", async () => {
  assert.equal(await outcome((await start({ org: a, name: "net.web" })).id), "done");
  assert.equal(await movedTo(db, a, "net.http"), `@${a}.net.web`);
  assert.equal((await first("SELECT count(*) AS n FROM audit_log WHERE org = ? AND action LIKE 'package.move%'", a)).n, 1);
});

test("another person's org has to approve, and then a week passes", async () => {
  const { id } = await start(http(b));
  assert.equal(await movedTo(db, a, "net.http"), null);
  assert.deepEqual((await moveNotices(db, bo, T0)).map((row) => [row.id, row.receiving, row.giving, row.possible]), [[id, true, false, true]]);
  assert.equal((await moveNotices(db, ana, T0)).length, 1);
  assert.equal((await approveMove(db, ana, id, T0 + 5)).error, "no_such_move", "the sender cannot approve");
  assert.deepEqual(await approveMove(db, bo, id, T0 + 10), { id });
  assert.equal((await approveMove(db, bo, id, T0 + 20)).error, "no_such_move", "only once");
  assert.equal(await finish(T0 + 9 + WAIT_SECONDS), 0);
  assert.equal(await movedTo(db, a, "net.http"), null);
  assert.equal((await moveNotices(db, ana, T0 + WAIT_SECONDS)).length, 1);
  assert.equal(await finish(T0 + 10 + WAIT_SECONDS), 1);
  assert.equal(await movedTo(db, a, "net.http"), `@${b}.net.http`);
  assert.equal(await ownsPackage(db, bo, b, "net.http"), true);
  assert.equal(await ownsPackage(db, bo, a, "net.http"), false, "the old name stays with its org");
  assert.equal((await moveNotices(db, ana, T0 + 20 + WAIT_SECONDS)).length, 0);

  await reopenPackage(db, ana, a, "net.http");
  assert.equal(await finish(T0 + 11 + WAIT_SECONDS), 0, "a repeated run does not close the old name again");
  assert.equal(await movedTo(db, a, "net.http"), null);
});

test("either side can end it, and nobody else", async () => {
  const cy = await person(3);
  const ended = async (who, approved) => {
    const { id } = await start(http(b));
    if (approved) assert.ok((await approveMove(db, bo, id, T0)).id);
    assert.equal(await endMove(db, cy, id, T0), false);
    assert.equal(await moveFor(db, cy, id, T0), null);
    assert.equal(await endMove(db, who, id, T0), true);
    assert.equal(await endMove(db, who, id, T0), false);
    return outcome(id);
  };
  assert.deepEqual([await ended(ana, false), await ended(bo, false), await ended(ana, true), await ended(bo, true)], ["cancelled", "declined", "stopped", "stopped"]);
  assert.equal(await finish(T0 + WAIT_SECONDS), 0);
  assert.equal(await movedTo(db, a, "net.http"), null);
});

test("a request without an answer runs out", async () => {
  const { id } = await start(http(b));
  const late = T0 + APPROVE_SECONDS;
  assert.equal((await moveFor(db, bo, id, late)).outcome, "expired", "even before the schedule closes it");
  assert.equal((await approveMove(db, bo, id, late)).error, "no_such_move");
  await finish(late);
  assert.equal(await outcome(id), "expired");
});

test("what cannot move is refused, with the reason", async () => {
  const error = async (to, name, now) => (await start(to, now, name)).error;
  assert.equal(await error(http(a)), "same_name");
  assert.equal(await error(http("nobody-here")), "no_such_org");
  assert.equal(await error(http(a2), "net.none"), "not_an_owner");
  assert.equal((await startMove(db, bo, http(a), http(b), T0)).error, "not_an_owner");
  await run("UPDATE org_members SET role = 'publisher' WHERE org = ?", a);
  assert.equal(await error(http(a2)), "not_an_owner", "publishing is not enough");
  await run("UPDATE org_members SET role = 'owner' WHERE org = ?", a);
  await addPackage(a, "net.empty");
  assert.equal(await error(http(a2), "net.empty"), "nothing_published");
  await addPackage(a2, "net.http_x");
  assert.equal(await error({ org: a2, name: "net.http-x" }), "name_not_free", "another spelling");
  assert.ok((await start(http(b))).id);
  assert.equal(await error(http(a2)), "move_open");
});

test("a package that is at the new name already can be joined, unless it has moved itself", async () => {
  await publish(a2, "net.http");
  assert.equal(await outcome((await start(http(a2))).id), "done");
  const back = () => startMove(db, ana, http(a2), http(a), T0);
  assert.equal((await back()).error, "name_not_free", "no circles");
  assert.equal(await reopenPackage(db, bo, a, "net.http"), false);
  assert.equal(await reopenPackage(db, ana, a, "net.http"), true);
  assert.equal(await reopenPackage(db, ana, a, "net.http"), false);
  assert.equal(await outcome((await back()).id), "done");
  assert.deepEqual([await movedTo(db, a, "net.http"), await movedTo(db, a2, "net.http")], [null, `@${a}.net.http`]);
});

test("a due move is checked again, and is void when something changed", async () => {
  const changes = {
    "the sender left": () => run("DELETE FROM org_members WHERE org = ? AND user_id = ?", a, ana),
    "the receiver left": () => run("DELETE FROM org_members WHERE org = ? AND user_id = ?", b, bo),
    "the old org changed hands": () => run("UPDATE orgs SET id = 'x' || id WHERE slug = ?", a),
    "the new org changed hands": () => run("UPDATE orgs SET id = 'x' || id WHERE slug = ?", b),
    "the name was taken": () => addPackage(b, "net.ht-tp"),
  };
  for (const [what, change] of Object.entries(changes)) {
    await run("INSERT INTO org_members VALUES (?, ?, 'owner'), (?, ?, 'owner') ON CONFLICT DO NOTHING", a, ana, b, bo);
    await run("DELETE FROM package_moves WHERE started_by = ?", ana);
    await run("UPDATE packages SET name = 'net.ht_tp', collision_key = 'net.ht-tp' WHERE org = ? AND name = 'net.zz'", a);
    if (!(await first("SELECT 1 FROM packages WHERE org = ? AND name = 'net.ht_tp'", a))) await publish(a, "net.ht_tp");
    const { id } = await start({ org: b, name: "net.ht_tp" }, T0, "net.ht_tp");
    assert.ok((await approveMove(db, bo, id, T0)).id, what);
    await change();
    assert.equal(await finish(T0 + WAIT_SECONDS), 0, what);
    assert.equal(await outcome(id), "void", what);
    assert.equal(await movedTo(db, a, "net.ht_tp"), null, what);
  }
});

test("the new name is ready once a version can be installed there", async () => {
  await start(http(a2));
  const ready = async () => (await whereNow(db, a, "net.http")).ready;
  assert.equal(await ready(), false);
  await run("INSERT INTO versions (org, name, version, sha256, size, repo_check, received_at) VALUES (?, 'net.http', '2.0.0', 'bb', 3, 'none', 6)", a2);
  assert.equal(await ready(), true);
  await run("UPDATE versions SET yanked = 1 WHERE org = ?", a2);
  assert.equal(await ready(), false);
});

test("a move that fails does not hold up the others", async () => {
  await publish(a, "net.two");
  for (const name of ["net.http", "net.two"]) {
    const { id } = await start({ org: b, name }, T0, name);
    await approveMove(db, bo, id, T0);
  }
  let calls = 0;
  const failsOnce = (_org, work) => {
    calls += 1;
    if (calls === 1) throw new Error("no lock");
    return work();
  };
  assert.equal(await finishMoves(db, failsOnce, T0 + WAIT_SECONDS), 1);
  assert.equal(await finish(T0 + WAIT_SECONDS), 1, "the next run does the other one");
});

test("a move that is no longer possible cannot be approved", async () => {
  const { id } = await start(http(b));
  await run("UPDATE users SET disabled_at = 1 WHERE id = ?", ana);
  assert.equal((await approveMove(db, bo, id, T0)).error, "no_longer_possible");
  assert.equal((await moveFor(db, bo, id, T0)).possible, false);
});

test("one person can start only so many in a day, and strangers fill no page", async () => {
  for (let n = 0; n <= MAX_DAILY_STARTS; n += 1) await publish(a, `net.n${n}`);
  const results = [];
  for (let n = 0; n <= MAX_DAILY_STARTS; n += 1) results.push(await start({ org: b, name: `net.n${n}` }, T0, `net.n${n}`));
  assert.deepEqual(results.map(({ error }) => error ?? "ok"), [...Array(MAX_DAILY_STARTS).fill("ok"), "too_many_moves"]);
  assert.equal((await moveNotices(db, bo, T0)).length, 3);
  assert.equal((await moveNotices(db, ana, T0)).length, MAX_DAILY_STARTS);
  assert.ok((await start(http(b), T0 + 86400)).id);
});
