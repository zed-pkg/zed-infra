/**
 * What PostgreSQL could do differently from D1: two writes at once. Needs the
 * database that on-postgres.ts describes, and is skipped without one.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";

import { postgresDatabase, translate } from "../shared/postgres.ts";

const TEMPLATE = process.env.PG_TEMPLATE;
const options = { skip: TEMPLATE ? false : "PG_TEMPLATE is not set" };
const NAME = `test_${process.pid}_adapter`;
let pg: any, pool: any, db: ReturnType<typeof postgresDatabase>;

const admin = async (sql: string) => {
  const client = new pg.Client({ database: "postgres" });
  await client.connect();
  await client.query(sql).finally(() => client.end());
};

before(async () => {
  if (!TEMPLATE) return;
  pg = createRequire(process.env.PG_MODULES ?? import.meta.url)("pg");
  await admin(`CREATE DATABASE ${NAME} TEMPLATE ${TEMPLATE}`);
  pool = new pg.Pool({ database: NAME, max: 20 });
  db = postgresDatabase(pool);
  await db.prepare("INSERT INTO users (id, login, created_at) VALUES ('u1', 'kim', 1)").run();
  await db.prepare("INSERT INTO orgs (slug, id, collision_key, created_at) VALUES ('acme', 'o1', 'acme', 1)").run();
  await db.prepare("INSERT INTO packages (org, name, collision_key, created_at, updated_at) VALUES ('acme', 'p', 'p', 1, 1)").run();
});
after(async () => {
  if (!TEMPLATE) return;
  await pool.end();
  await admin(`DROP DATABASE ${NAME}`);
});

test("SQL for D1 becomes SQL for PostgreSQL, and text in quotes stays", () => {
  const values = ["a", 1, null];
  for (const [from, to] of [
    ["a = ? AND b > ?", "a = $1::text AND b > $2::bigint"],
    ["?2 + ?2 WHERE a IS ?3", "$1::bigint + $1::bigint WHERE a IS NOT DISTINCT FROM NULL"],
    ["a IS NULL OR b IS NOT NULL OR c IS NOT ?1", "a IS NULL OR b IS NOT NULL OR c IS DISTINCT FROM $1::text"],
    ["'is it? IS it''s ?1' || a IS 'x'", "'is it? IS it''s ?1' || a IS NOT DISTINCT FROM 'x'"],
    ["CAST(user_id AS INTEGER) AS userId", 'CAST(user_id AS bigint) AS "userId"'],
    ["m.value ->> 'id' FROM json_each(?1) m", "(m.value::json) ->> 'id' FROM sqlite_json_each($1::text) m"],
  ]) assert.equal(translate(from, values).text, to);
  assert.deepEqual(translate("?2, ?3, ?1, ?2", values), { text: "$1::bigint, NULL, $2::text, $1::bigint", values: [1, "a"] });
  assert.throws(() => translate("?4", values), /no value for \?4/);
});

test("rows come back as from D1", options, async () => {
  assert.deepEqual(await db.prepare("SELECT count(*) AS n, sum(created_at) AS s, 1 = 1 AS yes, NULL AS none, '7' AS text FROM users").first(), { n: 1, s: 1, yes: 1, none: null, text: "7" });
  assert.equal(await db.prepare("SELECT 1 FROM users WHERE id = ?").bind("nobody").first(), null);
  assert.equal(await db.prepare("SELECT login FROM users").first("login"), "kim");
  await assert.rejects(db.prepare("SELECT 9007199254740993 AS n").first(), RangeError);
  const changed = await db.batch([db.prepare("UPDATE users SET created_at = 2 WHERE id = ?").bind("nobody"), db.prepare("INSERT INTO audit_log (at, actor, action, subject) SELECT 1, 'x', 'y', 'z' WHERE changes() = 1")]);
  assert.deepEqual(changed.map(({ meta }) => meta.changes), [0, 0]);
});

test("a failed batch leaves nothing", options, async () => {
  await assert.rejects(db.batch([
    db.prepare("INSERT INTO audit_log (at, actor, action, subject) VALUES (1, 'half', 'y', 'z')"),
    db.prepare("INSERT INTO users (id, login, created_at) VALUES ('u1', 'again', 1)"),
  ]), { code: "23505" });
  assert.equal(await db.prepare("SELECT count(*) AS n FROM audit_log WHERE actor = 'half'").first("n"), 0);
});

test("a statement that counts before it inserts keeps its limit when many run at once", options, async () => {
  const insert = (n: number) => db.prepare("INSERT INTO uploads (id, user_id, at, size) SELECT ?1, 'u1', 1, 1 WHERE (SELECT count(*) FROM uploads WHERE user_id = 'u1') < 5").bind(`up-${n}`).run()
    .then(({ meta }) => meta.changes, (error) => error.code);
  const answers = await Promise.all(Array.from({ length: 20 }, (_, n) => insert(n)));
  assert.equal(await db.prepare("SELECT count(*) AS n FROM uploads").first("n"), 5);
  assert.equal(answers.filter((one) => one === 1).length, 5);
});

test("whoever follows the change feed misses no version", options, async () => {
  const add = (client: any, version: string) => client.query(
    "INSERT INTO versions (org, name, version, sha256, size, repo_check, received_at) VALUES ('acme', 'p', $1, 'x', 1, 'none', 1)", [version]);
  const slow = await pool.connect();
  const fast = await pool.connect();
  const feed = async () => (await db.prepare("SELECT rowid AS seq, version FROM versions ORDER BY rowid").all()).results;
  await slow.query("BEGIN");
  await add(slow, "slow");
  const waiting = add(fast, "fast");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(await feed(), [], "the later one waits for the earlier one");
  await slow.query("COMMIT");
  await waiting;
  slow.release();
  fast.release();
  assert.deepEqual((await feed()).map(({ version }) => version), ["slow", "fast"]);
});

test("PostgreSQL has every table and column of D1", options, async () => {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) sqlite.exec(readFileSync(new URL(file, migrations), "utf8"));
  const expected = sqlite.prepare(
    `SELECT t.name || '.' || c.name || ' ' || c.type || iif(c."notnull" OR c.pk, ' NOT NULL', '') AS line
     FROM sqlite_master t JOIN pragma_table_info(t.name) c WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'`).all().map(({ line }) => line);
  const { rows } = await pool.query(
    `SELECT table_name || '.' || column_name || CASE data_type WHEN 'bigint' THEN ' INTEGER' ELSE ' ' || upper(data_type) END
       || CASE is_nullable WHEN 'NO' THEN ' NOT NULL' ELSE '' END AS line FROM information_schema.columns WHERE table_schema = 'public'`);
  const found = new Set(rows.map(({ line }: { line: string }) => line));
  assert.deepEqual(expected.filter((line) => !found.has(line)), [], "add it to neon/registry/schema.sql");
});
