import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { load, ordered, prefix } from "./history.mjs";
import { eventValues } from "./bridge.mjs";

test("replay every registry migration with foreign keys, including upgrade of populated identities", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    for (const { name, sql } of load().d1) {
      db.exec("BEGIN");
      db.exec(sql);
      db.exec("COMMIT");
      if (name === "0001_accounts.sql") {
        db.exec("INSERT INTO users VALUES ('u','fixture',1,NULL); INSERT INTO identities VALUES ('github','1','u','fixture')");
      }
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), [], name);
    }
    assert.equal(db.prepare("SELECT login FROM identities WHERE user_id='u'").get().login, "fixture");
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  } finally { db.close(); }
});

test("reject collisions and edits to applied history", () => {
  assert.throws(() => ordered("d1", ["0022_a.sql","0022_b.sql"]));
  assert.throws(() => ordered("shadow", ["0011_accounts_by_email.sql","0011_domain_codes.sql"]));
  assert.throws(() => prefix({ d1: ["a"], shadow: [] }, { d1: ["b"], shadow: [] }));
});

test("only explicit public projections may cross the database boundary", () => {
  const e = { org: "org", name: "pkg", version: "1", revision: 1, state: "listed", visibility: "public", digest: "a".repeat(64), size: 5 };
  assert.equal(eventValues(e).length, 7);
  for (const override of [{ visibility: "private" }, { visibility: undefined }, { token: "test" },
    { revision: 0 }, { state: "removed" }, { size: -1 }, { digest: "x" }]) {
    assert.throws(() => eventValues({ ...e, ...override }));
  }
});

import { readFileSync } from "node:fs";
import { project } from "./bridge.mjs";

test("public projection withstands duplicates, reordering, yanks and permanent removals", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(readFileSync(new URL("edge-projection.sql", import.meta.url), "utf8"));
    const binding = {
      prepare: sql => ({ bind: (...args) => () => db.prepare(sql).run(...args) }),
      batch(statements) {
        db.exec("BEGIN");
        try { statements.forEach(run => run()); db.exec("COMMIT"); }
        catch (e) { db.exec("ROLLBACK"); throw e; }
      }
    };
    const row = { org: "demo", name: "lib", version: "1.0.0", state: "listed", visibility: "public",
      digest: "b".repeat(64), size: 1, revision: 1 };
    const count = () => db.prepare("SELECT count(*) AS n FROM listed_versions").get().n;
    await project(binding, [row, row]);
    assert.equal(count(), 1);
    await assert.rejects(project(binding, [{ ...row, name: "two" }, { ...row, size: 2 }]), /conflicting/);
    assert.equal(count(), 1);
    await project(binding, [{ ...row, state: "yanked", revision: 2 }, row]);
    assert.equal(count(), 0);
    await project(binding, [{ ...row, revision: 3 }]);
    assert.equal(count(), 1);
    const gone = { ...row, revision: 4, state: "removed", digest: null, size: null };
    await project(binding, [gone, row, gone]);
    await assert.rejects(project(binding, [{ ...row, revision: 5 }]), /conflicting/);
    assert.equal(count(), 0);
    assert.equal(db.prepare("SELECT state FROM public_version").get().state, "removed");
  } finally { db.close(); }
});
