/** Needs the database that on-postgres.ts describes, and is skipped without one. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";

import { compare, copy } from "../scripts/copy-to-postgres.ts";

const TEMPLATE = process.env.PG_TEMPLATE;
const options = { skip: TEMPLATE ? false : "PG_TEMPLATE is not set" };
const NAME = `test_${process.pid}_copy`;
let pg: any, client: any, d1: DatabaseSync;

const admin = async (sql: string) => {
  const one = new pg.Client({ database: "postgres" });
  await one.connect();
  await one.query(sql).finally(() => one.end());
};

before(async () => {
  if (!TEMPLATE) return;
  pg = createRequire(process.env.PG_MODULES ?? import.meta.url)("pg");
  await admin(`CREATE DATABASE ${NAME} TEMPLATE ${TEMPLATE}`);
  client = new pg.Client({ database: NAME });
  await client.connect();
  await client.query("TRUNCATE reserved_orgs");
  d1 = new DatabaseSync(":memory:");
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) d1.exec(readFileSync(new URL(file, migrations), "utf8"));
  d1.exec(`
    INSERT INTO users (id, login, created_at) VALUES ('u1', 'o''brien “x” \\ é' || char(10) || '-- 1', 9007199254740991), ('u2', 'bo', 2);
    INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES ('github', '1', 'u1', 'a', 1), ('gitlab', '2', 'u1', 'b', 1), ('github', '3', 'u2', 'c', 1);
    DELETE FROM identities WHERE subject = '2';
    INSERT INTO orgs (slug, id, collision_key, created_by, created_at) VALUES ('acme', 'o1', 'acme', 'u1', 1);
    INSERT INTO packages (org, name, collision_key, description, created_at, updated_at) VALUES ('acme', 'p', 'p', '', 1, 1), ('acme', 'q', 'q', NULL, 1, 1);
    INSERT INTO audit_log (seq, at, actor, action, subject) VALUES (41, 1, 'u1', 'claim', 'acme');`);
  const version = d1.prepare("INSERT INTO versions (rowid, org, name, version, sha256, size, repo_check, received_at) VALUES (?, 'acme', 'p', ?, 'x', 1, 'none', 1)");
  for (let n = 1; n <= 1203; n += 1) if (n !== 700) version.run(n, `1.0.${n}`);
});
after(async () => {
  if (!TEMPLATE) return;
  await client.end();
  await admin(`DROP DATABASE ${NAME}`);
});

test("a row that cannot be stored leaves nothing behind", options, async () => {
  d1.exec("PRAGMA foreign_keys = OFF; INSERT INTO versions (rowid, org, name, version, sha256, size, repo_check, received_at) VALUES (5000, 'acme', 'nowhere', '1', 'x', 1, 'none', 1)");
  await assert.rejects(copy(d1, client), { code: "23503" });
  d1.exec("DELETE FROM versions WHERE rowid = 5000");
  assert.equal((await client.query("SELECT count(*) AS n FROM users")).rows[0].n, "0");
});

test("every row arrives with its number, and the next one follows", options, async () => {
  const counts = await copy(d1, client);
  assert.deepEqual([counts.versions, counts.users, counts.identities, counts.reserved_orgs > 1000], [1202, 2, 2, true]);
  assert.deepEqual(await compare(d1, client), []);
  const { rows } = await client.query("SELECT version FROM versions WHERE rowid IN (699, 700, 701) ORDER BY rowid");
  assert.deepEqual(rows.map((row: { version: string }) => row.version), ["1.0.699", "1.0.701"]);
  // D1 fills the copy of public data from here.
  assert.equal((await client.query("SELECT count(*) AS n FROM cache_outbox")).rows[0].n, String(1202 + 2 + 1));
});

test("a second copy is refused", options, async () => {
  await assert.rejects(copy(d1, client), /is not empty/);
});

test("the comparison finds a changed, a missing and an extra row", options, async () => {
  await client.query("BEGIN");
  await client.query("UPDATE versions SET yanked = 1 WHERE rowid = 5");
  await client.query("DELETE FROM identities WHERE subject = '3'");
  await client.query("INSERT INTO users (id, login, created_at) VALUES ('u3', 'new', 1)");
  const next = await client.query("INSERT INTO audit_log (at, actor, action, subject) VALUES (1, 'x', 'y', 'z') RETURNING seq");
  const number = await client.query("INSERT INTO versions (org, name, version, sha256, size, repo_check, received_at) VALUES ('acme', 'q', '1', 'x', 1, 'none', 1) RETURNING rowid");
  assert.deepEqual([next.rows[0].seq, number.rows[0].rowid], ["42", "1204"]);
  const found = (await compare(d1, client)).map(({ table, onlyInD1, onlyInPostgres }) => [table, onlyInD1, onlyInPostgres]);
  await client.query("ROLLBACK");
  assert.deepEqual(found.sort(), [["audit_log", 0, 1], ["identities", 1, 0], ["users", 0, 1], ["versions", 1, 2]]);
});
