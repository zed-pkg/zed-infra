import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import { copyDocuments } from "../registry-backup/src/documents.js";
import { TABLES } from "../registry-backup/src/index.js";
import { restoreStatements } from "../scripts/restore-registry-backup.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const NOW = Date.UTC(2027, 0, 31, 7, 17);
const VERSIONS = 1203;
let mf;
let db;
let bucket;

async function migrate(target) {
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await target.prepare(statement).run();
  }
}

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.ERROR),
      name: "backup",
      modulesRoot: root,
      modules: ["index.js", "documents.js"].map((file) => ({ type: "ESModule", path: `${root}registry-backup/src/${file}` })),
      compatibilityDate: "2026-08-28",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "registry", EMPTY: "restored" },
      r2Buckets: { BACKUPS: "backups", ARTIFACTS: "artifacts" },
    }),
  );
  db = await mf.getD1Database("DB");
  bucket = await mf.getR2Bucket("BACKUPS");
  await migrate(db);
  const run = (sql, ...values) => db.prepare(sql).bind(...values).run();
  await run("INSERT INTO users (id, login, created_at, disabled_at, avatar) VALUES ('u1', 'o''brien', 1, NULL, 7)");
  await run("INSERT INTO usernames VALUES ('obrien', 'o-brien', 'u1', 1)");
  await run("INSERT INTO identities VALUES ('github', '7', 'u1', 'o''brien', 'address-hash', 1)");
  await run("INSERT INTO identity_emails VALUES ('github', '7', 'o''brien@x.test', 1)");
  await run("INSERT INTO held_emails VALUES ('u1', 'o''brien@home.test', 1)");
  await run("INSERT INTO sessions VALUES ('session-hash', 'u1', 1, 2, 1)");
  await run("INSERT INTO authenticators VALUES ('u1', 'iv.sealed', 'o''brien', 9, 0, 0, 1, NULL)");
  await run("INSERT INTO recovery_codes VALUES ('u1', 'recovery-hash')");
  await run("INSERT INTO passkeys VALUES ('credential', 'u1', 'public-key', -7, 'laptop', 0, 1, NULL)");
  await run("INSERT INTO icons VALUES ('icon-hash', 'image/png', 'iVBORw0KGgo=')");
  await run("INSERT INTO orgs (slug, id, collision_key, created_by, created_at, contact_email, contact_links, show_email, icon) VALUES ('acme', 'org-1', 'acme', 'u1', 1, 'o''brien@x.test', '[\"https://discord.gg/a\"]', 0, 'icon-hash')");
  await run("INSERT INTO org_members VALUES ('acme', 'u1', 'owner')");
  await run("INSERT INTO tokens VALUES ('t1', 'u1', 'token-hash', 'ci', 'acme', 'upload', 1, 2, NULL)");
  await run("INSERT INTO tokens VALUES ('t2', 'u1', 'other-hash', 'old', NULL, 'upload', 1, 2, 9)");
  await run("INSERT INTO packages (org, name, collision_key, description, repo_url, created_at, updated_at) VALUES ('acme', 'net.http', 'net.http', ?, NULL, 1, 1)", "it's; new\nline -- “x”");
  await run("INSERT INTO audit_log VALUES (41, 1, 'u1', 'claim', 'acme', 'acme')");
  await run(
    `INSERT INTO org_transfers (id, org, org_id, started_by, to_provider, to_subject, to_login, started_at, expires_at)
     VALUES ('x1', 'acme', 'org-1', 'u1', 'github', '8', 'bo', 1, 2)`,
  );
  await run("INSERT INTO org_keys VALUES ('acme', 'laptop', 'z6Mk', 'active', 1, 'u1', NULL)");
  await run(
    `INSERT INTO package_moves (id, org, name, to_org, to_name, org_id, to_org_id, started_by, started_at, expires_at)
     VALUES ('m1', 'acme', 'net.http', 'acme', 'net.web', 'org-1', 'org-1', 'u1', 1, 2)`,
  );
  await run("INSERT INTO org_codes VALUES ('code-hash', 'acme', 'u1', 1, 2, NULL, NULL)");
  const insert = db.prepare("INSERT INTO versions VALUES ('acme', 'net.http', ?, 'aa', 3, 'org-1', 'proven', 77, 'u1', 't1', 5, 0, NULL)");
  await db.batch(Array.from({ length: VERSIONS }, (_, patch) => insert.bind(`1.0.${patch}`)));
  await run("INSERT INTO release_comments VALUES (3, 'c1', 'acme', 'net.http', '1.0.0', NULL, 0, 'u1', 1, 'does it''s; work?', 1, NULL, NULL)");
  await run("INSERT INTO release_comments VALUES (4, 'c2', 'acme', 'net.http', '1.0.0', 3, 1, 'u1', 0, '', 2, 3, 'u1')");
});

after(() => mf?.dispose());

async function runSchedule(time) {
  const worker = await mf.getWorker();
  const { outcome } = await worker.scheduled({ scheduledTime: new Date(time), cron: "17 7 * * *" });
  assert.equal(outcome, "ok");
}

test("every table is copied, apart from sessions, proofs, counted uploads, unfinished sign-ups and what is made again", async () => {
  const { results } = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf_%' ESCAPE '\\'")
    .all();
  assert.deepEqual(results.map((row) => row.name).sort(), [...TABLES, "account_proofs", "cli_requests", "domain_codes", "email_codes", "lost_inboxes", "org_invites", "package_vectors", "passkey_challenges", "reserved_orgs", "sessions", "signups", "uploads", "version_scans"].sort());
});

test("a backup restores into an empty database", async () => {
  await runSchedule(NOW);
  const key = "d1/2027-01-31/2027-01-31T07:17:00.000Z.jsonl.gz";
  const stored = Buffer.from(await (await bucket.get(key)).arrayBuffer());
  assert.ok(!gunzipSync(stored).includes("session-hash"));

  const empty = await mf.getD1Database("EMPTY");
  await migrate(empty);
  const statements = restoreStatements(stored);
  for (let start = 0; start < statements.length; start += 200) {
    await empty.batch(statements.slice(start, start + 200).map((sql) => empty.prepare(sql)));
  }
  for (const table of TABLES) {
    const sql = `SELECT * FROM ${table} ORDER BY rowid`;
    const [was, is] = [await db.prepare(sql).all(), await empty.prepare(sql).all()];
    assert.ok(was.results.length > 0, table);
    const expected = table === "tokens"
      ? was.results.map((row) => ({ ...row, revoked_at: row.revoked_at ?? NOW / 1000 }))
      : was.results;
    assert.deepEqual(is.results, expected, table);
  }
  const { n } = await empty.prepare("SELECT count(*) AS n FROM tokens WHERE revoked_at IS NULL").first();
  assert.equal(n, 0, "a token revoked after the backup must not work again");
});

test("a cut-off backup is refused", async () => {
  const [object] = (await bucket.list()).objects;
  const text = gunzipSync(Buffer.from(await (await bucket.get(object.key)).arrayBuffer())).toString();
  const rows = text.trimEnd().split("\n");
  assert.throws(() => restoreStatements(gzipSync(rows.slice(0, -1).join("\n"))), /incomplete/);
  assert.throws(() => restoreStatements(gzipSync(rows.toSpliced(rows.findIndex((row) => row.includes('"table":"versions"')), 1).join("\n"))), /incomplete: versions/);
});

test("copies older than 90 days go away, and nothing else does", async () => {
  await bucket.put("d1/2026-11-03/kept.jsonl.gz", "x");
  await bucket.put("d1/2026-10-01/old.jsonl.gz", "x");
  await bucket.put("other/2020-01-01/file", "x");
  await runSchedule(NOW + 1000);
  const keys = (await bucket.list()).objects.map((object) => object.key);
  assert.ok(!keys.includes("d1/2026-10-01/old.jsonl.gz"));
  assert.ok(keys.includes("d1/2026-11-03/kept.jsonl.gz"));
  assert.ok(keys.includes("other/2020-01-01/file"));
  assert.equal(keys.filter((key) => !key.startsWith("documents/")).length, 4);
});

test("version documents are copied with their metadata, and a changed one does not replace the copy", async () => {
  const artifacts = await mf.getR2Bucket("ARTIFACTS");
  const key = "metadata/acme/net.http/1.0.0.json";
  const put = (at, text) => artifacts.put(at, text, { customMetadata: { userId: "u1" }, httpMetadata: { contentType: "application/json" } });
  const good = await put(key, "good");
  await artifacts.put("artifacts/abc.tar.gz", "bytes");
  const copies = async () => (await bucket.list({ prefix: "documents/" })).objects.map((object) => object.key);
  await runSchedule(NOW + 2000);
  assert.deepEqual(await copies(), [`documents/${key}/${good.etag}`]);
  const copy = await bucket.get(`documents/${key}/${good.etag}`);
  assert.deepEqual([await copy.text(), copy.customMetadata, copy.httpMetadata.contentType], ["good", { userId: "u1" }, "application/json"]);

  await put(key, "damaged");
  await runSchedule(NOW + 3000);
  assert.equal((await copies()).length, 2);
  await artifacts.delete(key);
  await runSchedule(NOW + 4000);
  assert.equal((await copies()).length, 2, "a deleted document keeps its copies");

  for (let n = 0; n < 5; n += 1) await put(`metadata/acme/more/1.0.${n}.json`, String(n));
  const env = { ARTIFACTS: artifacts, BACKUPS: bucket };
  assert.deepEqual(await copyDocuments(env, 3), { copied: 3, left: 2 });
  assert.deepEqual(await copyDocuments(env, 3), { copied: 2, left: 0 });
  assert.deepEqual(await copyDocuments(env, 3), { copied: 0, left: 0 });
});
