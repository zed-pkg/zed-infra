import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { load } from "./history.mjs";
import { connection, migrate } from "./migrate.mjs";
import { receive } from "./bridge.mjs";

test("no implicit target or pooled endpoint", () => {
  assert.throws(() => connection({}));
  assert.throws(() => connection({ SHADOW_HOST: "ep-x-pooler.us-east-1.aws.neon.tech" }), /direct/);
});

test("fresh isolated PostgreSQL database, parallel migrators, rollback and ordered delivery", async () => {
  assert.equal(process.env.PGHOST, "127.0.0.1");
  assert.equal(process.env.PGDATABASE, "zpkg_test");
  const a = new pg.Client(), b = new pg.Client();
  try {
    await Promise.all([a.connect(), b.connect()]);
    assert.equal((await a.query("SELECT to_regnamespace('zpkg_shadow') AS existing")).rows[0].existing, null);
    const files = load().shadow;
    assert.equal((await migrate(a, false)).length, files.length);
    const results = await Promise.all([migrate(a, true), migrate(b, true)]);
    assert.deepEqual(results.map(r => r.length).sort((x, y) => x-y), [0, files.length]);
    await assert.rejects(migrate(a, true, files.map(f => ({ ...f, sha256: "changed" }))), /unknown/);
    await assert.rejects(migrate(a, true, [...files, {
      name: "9999_test.sql", sha256: "test", sql: "CREATE TABLE zpkg_shadow.probe(n int); SELECT 1/0",
    }]), /division by zero/);
    assert.equal((await a.query("SELECT to_regclass('zpkg_shadow.probe') AS probe")).rows[0].probe, null);
    assert.deepEqual(await migrate(a, true), []);
    const e = { org: "acme", name: "net.http", version: "1.0.0", visibility: "public", revision: 1,
      digest: "a".repeat(64), size: 42, state: "listed" };
    const yank = { ...e, revision: 2, state: "yanked" };
    const gone = { ...e, revision: 3, state: "removed", digest: null, size: null };
    await receive(a, [e, e, yank, e]);
    await assert.rejects(receive(a, [{ ...e, name: "other" }, { ...e, revision: 2 }]), /conflicting/);
    await assert.rejects(receive(a, [{ ...e, revision: 3, digest: "e".repeat(64) }]), /conflicting/);
    assert.deepEqual((await a.query("SELECT state FROM zpkg_shadow.versions")).rows, [{ state: "yanked" }]);
    await receive(b, [gone, yank, gone]);
    await assert.rejects(receive(a, [{ ...e, revision: 4 }]), /conflicting/);
    assert.deepEqual((await a.query("SELECT state,digest FROM zpkg_shadow.versions")).rows, [{ state: "removed", digest: null }]);
  } finally { await Promise.all([a.end(), b.end()]); }
});
