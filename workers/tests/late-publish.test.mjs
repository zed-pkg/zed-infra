import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test, { after, before, beforeEach } from "node:test";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import { setYanked, storeVersion, versionMetadataKey } from "../shared/edge-publish.js";
import { OrgLock, withOrgLock } from "../shared/org-lock.js";
import { finishTransfers } from "../shared/org-transfers.js";
import { startMove } from "../shared/package-moves.js";
import { tarEntry, tarGz } from "./archive.mjs";

// An org changes hands, or a package moves, while a publish or a withdrawal
// waits for R2. D1 and R2 are real. `whileStoring` runs right after the version
// is in R2 and before it is recorded.

// The names of now, and those that are to replace them.
const SCOPES = ["upload", "yank", "packages:create", "packages:publish", "packages:modify"];
let mf;
let db;
let bucket;
let env;
let held;
let whileStoring = null;
let org;
let count = 0;

const run = (sql, ...values) => db.prepare(sql).bind(...values).run();
const first = (sql, ...values) => db.prepare(sql).bind(...values).first();

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.ERROR),
      modules: true,
      script: "export default {}",
      compatibilityDate: "2026-08-28",
      d1Databases: { DB: "registry" },
      r2Buckets: { ARTIFACTS: "artifacts" },
    }),
  );
  db = await mf.getD1Database("DB");
  bucket = await mf.getR2Bucket("ARTIFACTS");
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await db.prepare(statement).run();
  }
  await run("INSERT INTO users (id, login, created_at) VALUES ('ana', 'ana', 1), ('bo', 'bo', 1)");
});

after(() => mf?.dispose());

beforeEach(async (t) => {
  count += 1;
  org = `late-${count}`;
  held = new Map();
  whileStoring = null;
  const lock = new OrgLock({
    storage: { get: async (key) => held.get(key), put: async (key, value) => held.set(key, value), delete: async (key) => held.delete(key), deleteAll: async () => held.clear() },
  });
  env = {
    DB: db,
    ORG_LOCK: { idFromName: (name) => name, get: () => ({ fetch: (url, init) => lock.fetch(new Request(url, init)) }) },
    ARTIFACTS: {
      head: (key) => bucket.head(key),
      get: (key) => bucket.get(key),
      delete: (key) => bucket.delete(key),
      async put(key, value, { onlyIf, ...options }) {
        const stored = await bucket.put(key, value, { ...options, ...(onlyIf && { onlyIf: onlyIf instanceof Headers ? { etagDoesNotMatch: "*" } : onlyIf }) });
        if (onlyIf) {
          const meanwhile = whileStoring;
          whileStoring = null;
          await meanwhile?.();
        }
        return stored;
      },
    },
  };
  // One person publishes more new packages here than anybody may in an hour.
  await run("DELETE FROM uploads");
  await run("UPDATE packages SET created_by = NULL");
  await run("INSERT INTO orgs (slug, id, collision_key, created_at, verified_by) VALUES (?1, ?1 || '-id', ?1, 1, 'dns:x.test')", org);
  await run("INSERT INTO org_members (org, user_id, role) VALUES (?, 'ana', 'owner')", org);
  // The repository names whichever org id is asked about.
  t.mock.method(globalThis, "fetch", async (request) => {
    const url = String(request.url ?? request);
    if (!url.includes("/contents/")) return Response.json({ id: 77, owner: { id: 7 } });
    return new Response(`zpkg-verify=${(await first("SELECT id FROM orgs WHERE slug = ?", org)).id}`);
  });
});

/** `userId` publishes `@<org>.net.http`. */
async function publish(userId, version) {
  const pkg = { org, project: "net", name: "http", version, description: `by ${userId}`, repository: { vcs: "git", url: "https://github.com/acme/http" } };
  const manifest = `[package]\norg = "${org}"\nproject = "net"\nname = "http"\nversion = "${version}"\n[package.repository]\nvcs = "git"\nurl = "https://github.com/acme/http"\n`;
  const bytes = tarGz(tarEntry("pkg/.zpkg.toml", manifest));
  const meta = { manifest: { package: pkg }, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength, vcs_tag: `v${version}`, format: "tar.gz" };
  const { status, body } = await storeVersion({ userId, tokenOrg: null, scopes: SCOPES }, env, { org, name: "net.http", version }, meta, bytes);
  return [status, body.error];
}

const inBucket = async (version) => (await bucket.head(versionMetadataKey(org, "net.http", version))) !== null;
const inDatabase = async (version) => (await first("SELECT 1 FROM versions WHERE org = ? AND version = ?", org, version)) !== null;
const logged = async (version) =>
  (await first("SELECT count(*) AS n FROM audit_log WHERE org = ? AND action = 'version.publish' AND subject = ?", org, `net.http@${version}`)).n;

/** Bo has approved, and the week is over. */
const transferIsDue = () =>
  run(
    `INSERT INTO org_transfers (id, org, org_id, started_by, to_provider, to_subject, to_login, started_at, expires_at, to_user, proof, approved_at, finish_at)
     VALUES (?1, ?1, ?1 || '-id', 'ana', 'zpkg', 'bo', 'bo', 1, 2, 'bo', 'dns:x.test', 1, 2)`,
    org,
  );
const handOver = () => finishTransfers(db, (name, work) => withOrgLock(env, name, "exclusive", work));
/** As if the Worker could not renew it for 30 seconds. */
const loseLock = () => held.clear();

test("a handover waits for a publish that holds the lock", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  await transferIsDue();
  let changed;
  whileStoring = async () => { changed = await handOver(); };
  assert.deepEqual(await publish("ana", "1.0.1"), [201, undefined]);
  assert.equal(changed, 0);
  assert.deepEqual([await inBucket("1.0.1"), await inDatabase("1.0.1"), await logged("1.0.1")], [true, true, 1]);
  assert.equal(await handOver(), 1, "afterwards it can");
});

test("a publish that lost the lock to a handover leaves nothing behind", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  await transferIsDue();
  let changed;
  whileStoring = async () => { loseLock(); changed = await handOver(); };
  assert.deepEqual(await publish("ana", "1.0.1"), [403, "not_an_org_member"]);
  assert.equal(changed, 1);
  assert.deepEqual([await inBucket("1.0.1"), await inDatabase("1.0.1"), await logged("1.0.1")], [false, false, 0]);
  assert.deepEqual([await inBucket("1.0.0"), await inDatabase("1.0.0")], [true, true], "older versions stay");

  assert.deepEqual(await publish("bo", "1.0.1"), [201, undefined], "the new holder can use the number");
  const { org_id: orgId, published_by: by } = await first("SELECT org_id, published_by FROM versions WHERE org = ? AND version = '1.0.1'", org);
  assert.equal(by, "bo");
  assert.notEqual(orgId, `${org}-id`);
});

test("a publish that lost the lock to a move leaves nothing behind", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  whileStoring = async () => {
    loseLock();
    const moved = await withOrgLock(env, org, "exclusive", () => startMove(db, "ana", { org, name: "net.http" }, { org, name: "net.web" }));
    assert.equal(moved.error, undefined);
  };
  assert.deepEqual(await publish("ana", "1.0.1"), [409, "package_moved"]);
  assert.deepEqual([await inBucket("1.0.1"), await inDatabase("1.0.1"), await logged("1.0.1")], [false, false, 0]);
});

test("a version that was stored in time can still be repaired after a handover", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  await transferIsDue();
  assert.equal(await handOver(), 1);
  await run("DELETE FROM versions WHERE org = ?", org);
  assert.deepEqual(await publish("bo", "1.0.0"), [409, "version_already_published"]);
  assert.equal((await first("SELECT org_id FROM versions WHERE org = ?", org)).org_id, `${org}-id`, "it is still the old holder's");
});

async function yank(userId, version, yanked) {
  const { status, body } = await setYanked({ userId, tokenOrg: null, scopes: SCOPES }, env, { org, name: "net.http", version }, yanked);
  return [status, body.error];
}
/** What the bucket says, in the document and beside it, and what the database says. */
async function isYanked(version) {
  const object = await bucket.get(versionMetadataKey(org, "net.http", version));
  const row = await first("SELECT yanked FROM versions WHERE org = ? AND version = ?", org, version);
  return [(await object.json()).yanked === true, object.customMetadata.yanked === "true", row.yanked === 1];
}
const yanksLogged = async () => (await first("SELECT count(*) AS n FROM audit_log WHERE org = ? AND action LIKE 'version.%yank'", org)).n;

test("withdrawing and restoring change the bucket and the database", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  assert.deepEqual(await yank("ana", "1.0.0", true), [200, undefined]);
  assert.deepEqual(await isYanked("1.0.0"), [true, true, true]);
  assert.deepEqual(await yank("ana", "1.0.0", false), [200, undefined]);
  assert.deepEqual(await isYanked("1.0.0"), [false, false, false]);
  assert.equal(await yanksLogged(), 2);
});

test("a withdrawal that lost the lock to a handover is undone", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  await transferIsDue();
  let changed;
  whileStoring = async () => { loseLock(); changed = await handOver(); };
  assert.deepEqual(await yank("ana", "1.0.0", true), [403, "not_an_org_member"]);
  assert.equal(changed, 1);
  assert.deepEqual(await isYanked("1.0.0"), [false, false, false]);
  assert.equal(await yanksLogged(), 0);
});

test("undoing it does not touch what the new holder did meanwhile", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  assert.deepEqual(await yank("ana", "1.0.0", true), [200, undefined]);
  await transferIsDue();
  whileStoring = async () => {
    loseLock();
    assert.equal(await handOver(), 1);
    assert.deepEqual(await yank("bo", "1.0.0", true), [200, undefined]);
  };
  assert.deepEqual(await yank("ana", "1.0.0", false), [403, "not_an_org_member"]);
  assert.deepEqual(await isYanked("1.0.0"), [true, true, true]);
});

test("of two changes to one version at once, the later one is refused", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  const { get } = env.ARTIFACTS;
  env.ARTIFACTS.get = async (key) => {
    const object = await get(key);
    env.ARTIFACTS.get = get;
    assert.deepEqual(await yank("ana", "1.0.0", true), [200, undefined]);
    return object;
  };
  assert.deepEqual(await yank("ana", "1.0.0", false), [503, "version_busy"]);
  assert.deepEqual(await isYanked("1.0.0"), [true, true, true]);
});

test("repairing a withdrawn version keeps it withdrawn", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  assert.deepEqual(await yank("ana", "1.0.0", true), [200, undefined]);
  await run("DELETE FROM versions WHERE org = ?", org);
  assert.deepEqual(await publish("ana", "1.0.0"), [409, "version_already_published"]);
  assert.deepEqual(await isYanked("1.0.0"), [true, true, true]);
});

test("a version whose storing got no answer is still recorded", { timeout: 60_000 }, async () => {
  const { put } = env.ARTIFACTS;
  // R2 has it, and the second try finds it there.
  env.ARTIFACTS.put = async (key, value, options) => ((await put(key, value, options)), options.onlyIf ? null : {});
  assert.deepEqual(await publish("ana", "1.0.0"), [409, "version_already_published"]);
  assert.deepEqual([await inBucket("1.0.0"), await inDatabase("1.0.0"), await logged("1.0.0")], [true, true, 1]);
});

test("but not if the org changed hands meanwhile", { timeout: 60_000 }, async () => {
  assert.deepEqual(await publish("ana", "1.0.0"), [201, undefined]);
  await transferIsDue();
  const { put } = env.ARTIFACTS;
  env.ARTIFACTS.put = async (key, value, options) => ((await put(key, value, options)), options.onlyIf ? null : {});
  whileStoring = async () => { loseLock(); assert.equal(await handOver(), 1); };
  assert.deepEqual(await publish("ana", "1.0.1"), [409, "version_already_published"]);
  assert.deepEqual([await inDatabase("1.0.1"), await logged("1.0.1")], [false, 0]);
});
