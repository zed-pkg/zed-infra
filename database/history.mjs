import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const roots = { d1: "../workers/registry-db/migrations/", shadow: "../neon/registry-shadow/migrations/" };
const lock = new URL("./migrations.lock.json", import.meta.url);
const legacy = ["0011_accounts_by_email.sql", "0011_domain_codes.sql"];

export function ordered(lane, files) {
  assert.ok(files.length > 0, "missing migrations");
  for (const [i, name] of files.entries()) {
    assert.match(name, /^\d{4}_[a-z0-9_]+\.sql$/);
    const previous = files[i - 1];
    if (!previous) continue;
    if (lane === "d1" && previous === legacy[0] && name === legacy[1]) continue;
    assert.ok(previous.slice(0, 4) < name.slice(0, 4), "duplicate or reordered migration " + name);
  }
}

export function prefix(history, candidate) {
  for (const lane of Object.keys(roots)) {
    assert.deepEqual(candidate[lane].slice(0, history[lane].length), history[lane], "migration history changed in " + lane);
  }
}

export function load(append = false) {
  const result = {}, manifest = {};
  for (const [lane, root] of Object.entries(roots)) {
    const dir = new URL(root, import.meta.url);
    const files = readdirSync(dir).sort();
    ordered(lane, files);
    result[lane] = files.map(name => {
      const sql = readFileSync(new URL(name, dir), "utf8");
      assert.ok(sql.trim(), "empty migration " + name);
      return { name, sha256: createHash("sha256").update(sql).digest("hex"), sql };
    });
    manifest[lane] = result[lane].map(({ name, sha256 }) => ({ name, sha256 }));
  }
  const baseline = JSON.parse(readFileSync(lock));
  prefix(baseline, manifest);
  if (append) writeFileSync(lock, JSON.stringify(manifest, null, 2) + "\n");
  else assert.deepEqual(manifest, baseline, "append new migrations to the reviewed lockfile");
  return result;
}

if (import.meta.main) {
  const mode = process.argv[2];
  assert.ok(["check", "append"].includes(mode), "use check or append");
  const files = load(mode === "append");
  if (mode === "check" && process.argv[3]) prefix(JSON.parse(readFileSync(process.argv[3])), JSON.parse(readFileSync(lock)));
  console.log("checked %d registry D1 and %d PostgreSQL shadow migrations", files.d1.length, files.shadow.length);
}
