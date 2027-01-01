import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test, { after, before, beforeEach } from "node:test";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import { isPacked, readArchive } from "../shared/archive-files.js";
import { tarEntry, tarGz, zip } from "./archive.mjs";
import { crawlModules } from "./crawl-modules.mjs";

// What the website's publish form does in the real registry Worker, with a
// real D1 and R2. Every other host is a list of addresses and answers.

const root = fileURLToPath(new URL("../", import.meta.url));
const COMMIT = "c".repeat(40);
const ORG_ID = "6b1f7a52-6f0a-4e0e-9a63-0c2f6f3c9a10";
const REPO = "https://github.com/acme/http";
const answers = new Map();
const asked = [];
let mf;
let db;
let bucket;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifest = (version, more = "", org = "acme") =>
  `[package]\norg = "${org}"\nproject = "net"\nname = "http"\nversion = "${version}"\n${more}[package.repository]\nvcs = "git"\nurl = "${REPO}"\n`;

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.NONE),
      workers: [
        {
          name: "asks-registry",
          modules: true,
          compatibilityDate: "2026-08-28",
          serviceBindings: { REGISTRY: { name: "registry", entrypoint: "site" } },
          script: `export default { fetch(request, env) { return env.REGISTRY.fetch(request); } }`,
        },
        {
          name: "registry",
          modules: crawlModules("registry-proxy/src/entry.js").map((path) => ({ type: "ESModule", path: `${root}${path}` })),
          modulesRoot: root,
          compatibilityDate: "2026-08-28",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: { DB: "registry" },
          r2Buckets: { ARTIFACTS: "artifacts" },
          durableObjects: { ORG_LOCK: { className: "OrgLock", useSQLite: true } },
          bindings: { EDGE_PUBLISH_ENABLED: "true", REGISTRY_BACKEND: "edge", ORIGIN_URL: "" },
          outboundService: (request) => {
            asked.push(request.url);
            const answer = answers.get(request.url);
            if (answer === undefined) return new Response("no", { status: 404 });
            if (answer instanceof URL) return new Response(null, { status: 302, headers: { location: answer.href } });
            return answer instanceof Uint8Array || typeof answer === "string" ? new Response(answer) : Response.json(answer);
          },
        },
      ],
    }),
  );
  db = await mf.getD1Database("DB", "registry");
  bucket = await mf.getR2Bucket("ARTIFACTS", "registry");
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await db.prepare(statement).run();
  }
  await db.batch([
    db.prepare("INSERT INTO users (id, login, created_at) VALUES ('ana', 'ana', 1), ('eve', 'eve', 1)"),
    db.prepare("INSERT INTO orgs (slug, id, collision_key, created_at) VALUES ('acme', ?, 'acme', 1), ('other', 'x', 'other', 1)").bind(ORG_ID),
    db.prepare("INSERT INTO org_members (org, user_id, role) VALUES ('acme', 'ana', 'owner'), ('other', 'eve', 'owner')"),
  ]);
  answers.set("https://api.github.com/repos/acme/http", { id: 77, owner: { id: 7 } });
  answers.set("https://api.github.com/repos/acme/http/contents/.well-known/zpkg-verify.txt", `zpkg-verify=${ORG_ID}`);
  answers.set("https://api.github.com/repos/acme/http/commits/tags/v1.0.0", COMMIT);
});

after(() => mf?.dispose());

/** Send the form for `@acme.net.http`, with these fields changed. */
async function send(from, fields = {}, user = "ana") {
  const form = new FormData();
  for (const [name, value] of Object.entries({ from, org: "acme", tag: "v1.0.0", ...fields })) {
    if (value instanceof Uint8Array) form.set(name, new Blob([value]), "code.zip");
    else form.set(name, value);
  }
  const encoded = new Response(form);
  const response = await (await mf.getWorker("asks-registry")).fetch("https://registry.zpkg.net/publish", {
    method: "POST",
    headers: { "content-type": encoded.headers.get("content-type"), "x-zpkg-user": user },
    body: Buffer.from(await encoded.arrayBuffer()),
  });
  return { status: response.status, ...(await response.json()) };
}

const typed = (version) => ({ project: "net", name: "http", version, repository: REPO });
const document = async (version) => (await bucket.get(`metadata/acme/net.http/versions/${version}.json`)).json();
async function stored(version) {
  const { sha256: sum, format } = await document(version);
  const bytes = new Uint8Array(await (await bucket.get(`artifacts/${sum}.${format}`)).arrayBuffer());
  assert.equal(sha256(bytes), sum);
  return { bytes, files: new Map(readArchive(bytes).map(({ path, data }) => [path, new TextDecoder().decode(data)])) };
}

// One person publishes everything here, more than an account may in an hour.
beforeEach(() => db.prepare("DELETE FROM uploads").run());

test("a zip without a manifest gets one from the form", async () => {
  const result = await send("file", { file: zip("http-1.0/src/a.js", "code"), ...typed("1.0.0"), description: 'say "hi"' });
  assert.deepEqual([result.status, result.org, result.project, result.name], [201, "acme", "net", "http"]);
  const { files } = await stored("1.0.0");
  assert.deepEqual([...files.keys()], ["pkg/.zpkg.toml", "pkg/src/a.js"]);
  assert.match(files.get("pkg/.zpkg.toml"), /org = "acme"[\s\S]*name = "http"[\s\S]*description = "say \\"hi\\""[\s\S]*url = "https:\/\/github\.com\/acme\/http"/);
  const { checks, vcs_tag, vcs_commit, package: facts } = await document("1.0.0");
  assert.deepEqual(checks, { repository: "proven", vcs_tag: "unchecked" });
  assert.deepEqual([vcs_tag, vcs_commit, facts.description], ["v1.0.0", undefined, 'say "hi"']);
  const row = await db.prepare("SELECT published_by, token_id, repo_id FROM versions WHERE version = '1.0.0'").first();
  assert.deepEqual(row, { published_by: "ana", token_id: null, repo_id: 77 });
  assert.equal((await send("file", { file: zip("a", "other"), ...typed("1.0.0") })).error, "version_already_published");
});

test("the manifest in the archive decides, and the form may not contradict it", async () => {
  const file = tarGz(tarEntry("t/.zpkg.toml", manifest("1.1.0")), tarEntry("t/README.md", "kept"));
  for (const [fields, why] of [
    [{ version: "1.1.1" }, /form says version "1\.1\.1".*says "1\.1\.0"/],
    [{ name: "https" }, /form says name/],
    [{ repository: "https://github.com/acme/else" }, /names another repository/],
  ]) {
    const refused = await send("file", { file, ...fields });
    assert.equal(refused.status, 422);
    assert.match(refused.detail, why);
  }
  assert.equal((await send("file", { file, repository: `${REPO}.git` })).status, 201);
  assert.ok((await stored("1.1.0")).files.has("pkg/README.md"), "a file is published as it was sent");

  for (const [text, why] of [
    ["[package", /not valid TOML/],
    [manifest("1.1.2", "", "other"), /form says org "acme"/],
    ['[package]\norg = "acme"\n', /needs org, name, version and repository/],
    [`${manifest("1.1.2")}[targets.rust]\ndir = "r"\n`, /makes several packages/],
  ]) assert.match((await send("file", { file: tarGz(tarEntry(".zpkg.toml", text)) })).detail, why);
});

test("only a member publishes, and only from a repository that names the org", async () => {
  const before = asked.length;
  const fields = { file: zip("a", "x"), ...typed("2.0.0") };
  assert.equal((await send("file", fields, "eve")).error, "not_an_org_member");
  assert.equal((await send("file", fields, "nobody")).error, "unauthorized");
  assert.equal((await send("url", { ...fields, url: "https://cdn.test/a.zip", sha256: "a".repeat(64) }, "eve")).error, "not_an_org_member");
  assert.equal(asked.length, before, "nothing was fetched for them");
  answers.set("https://api.github.com/repos/popular/tool", { id: 78, owner: { id: 8 } });
  const refused = await send("file", { ...fields, repository: "https://github.com/popular/tool" });
  assert.deepEqual([refused.status, refused.error], [403, "repository_not_verified"]);
  assert.match(refused.detail, new RegExp(`zpkg-verify=${ORG_ID}`));
  assert.equal(await bucket.head("metadata/acme/net.http/versions/2.0.0.json"), null);
});

test("a tag is fetched by its commit, without tests and CI files", async () => {
  const code = `https://codeload.github.com/acme/http/tar.gz/${COMMIT}`;
  const tree = (...more) =>
    tarGz(
      tarEntry("pax_global_header", `52 comment=${COMMIT}\n`, { type: "g" }),
      ...["src/a.js", "tests/a.js", ".github/workflows/ci.yml", "README.md", "LICENSE", ".well-known/zpkg-verify.txt"].map((name) => tarEntry(`http-c/${name}`, name)),
      ...more,
    );
  answers.set(code, tree(tarEntry("http-c/.zpkg.toml", manifest("3.0.0"))));
  assert.equal((await send("tag", { repository: REPO })).status, 201);
  assert.deepEqual([...(await stored("3.0.0")).files.keys()], ["pkg/.well-known/zpkg-verify.txt", "pkg/.zpkg.toml", "pkg/LICENSE", "pkg/src/a.js"]);
  const { vcs_commit, checks } = await document("3.0.0");
  assert.equal(vcs_commit, COMMIT);
  assert.deepEqual(checks, { repository: "proven", vcs_tag: "checked", vcs_commit: "checked" });

  assert.match((await send("tag", { repository: REPO, tag: "v9" })).detail, /has no tag v9/);
  assert.match((await send("tag", { repository: "https://codeberg.org/acme/http" })).detail, /upload a file/);
  for (const [extra, why] of [
    [tarEntry("http-c/.zedignore", "x"), /\.zedignore/],
    [tarEntry("http-c/.atto.pkg.toml", "x"), /\.atto\.pkg\.toml/],
    [tarEntry("http-c/.zpkg.toml", `${manifest("3.0.1")}[publish]\nexclude = ["x"]\n`), /publish\.exclude/],
  ]) {
    answers.set(code, tree(extra));
    assert.match((await send("tag", typed("3.0.1"))).detail, why);
  }
});

test("a file at an address needs its checksum, and every redirect a public host", async () => {
  const bytes = zip("h/a.js", "from a cdn");
  const url = "https://cdn.test/http.zip";
  answers.set(url, new URL("https://files.test/1"));
  answers.set("https://files.test/1", bytes);
  const fields = { ...typed("4.0.0"), url };
  assert.match((await send("url", fields)).detail, /Give the SHA-256/);
  assert.equal((await send("url", { ...fields, sha256: "0".repeat(64) })).error, "artifact_digest_mismatch");
  assert.equal((await send("url", { ...fields, sha256: sha256(bytes).toUpperCase() })).status, 201);
  assert.equal((await document("4.0.0")).mirrors, undefined, "the file there is not the one we made");

  for (const to of ["http://files.test/1", "https://localhost/1", "https://127.0.0.1/1", "https://a:b@files.test/1"]) {
    answers.set(url, new URL(to));
    assert.match((await send("url", { ...fields, version: "4.0.1", sha256: sha256(bytes) })).detail, /https, with a public host/, to);
  }
  answers.set(url, new URL(url));
  assert.match((await send("url", { ...fields, version: "4.0.1", sha256: sha256(bytes) })).detail, /too many/);
  assert.match((await send("url", { ...fields, url: "https://gone.test/x", sha256: sha256(bytes) })).detail, /gone\.test answered 404/);
});

test("what zed pack made keeps its bytes, and its address becomes a second source", async () => {
  const packed = tarGz(tarEntry("pkg/.zpkg.toml", manifest("5.0.0")), tarEntry("pkg/a.js", "x"));
  const url = `https://cdn.test/mine/artifacts/${sha256(packed)}.tar.gz`;
  answers.set(url, packed);
  assert.equal((await send("url", { url, sha256: sha256(packed) })).sha256, sha256(packed));
  assert.deepEqual((await document("5.0.0")).mirrors, [
    { kind: "object-store", url: "https://cdn.test/mine", serves: { artifacts: true, metadata: false, index: false } },
  ]);

  // A folder `pkg` that somebody zipped by hand, in a form that installers would not take.
  const byHand = zip("pkg/.zpkg.toml", manifest("5.1.0"), { comment: "by hand" });
  const result = await send("file", { file: byHand });
  assert.equal(result.status, 201);
  assert.notEqual(result.sha256, sha256(byHand));
  assert.ok(isPacked(readArchive((await stored("5.1.0")).bytes)));
});

test("an app, or a library with a range, is not published from the website either", async () => {
  const app = tarEntry("h/.atto.toml", '[package]\nname = "@acme.net.http"\n');
  const library = (version) => tarEntry("h/.atto.pkg.toml", `[package]\nname = "@acme.net.http"\n[dependencies]\n"@acme.net.low" = "${version}"\n`);
  const refused = await send("file", { file: tarGz(app), ...typed("6.1.0") });
  assert.deepEqual([refused.status, refused.error], [422, "invalid_artifact"]);
  assert.match(refused.detail, /an app cannot be published/);
  assert.match((await send("file", { file: tarGz(library("^1.0.0")), ...typed("6.1.0") })).detail, /needs an exact version/);
  assert.equal((await send("file", { file: tarGz(library("1.0.0")), ...typed("6.1.0") })).status, 201);

  const code = `https://codeload.github.com/acme/http/tar.gz/${COMMIT}`;
  answers.set(code, tarGz(app, tarEntry("h/.zpkg.toml", manifest("3.0.2"))));
  assert.match((await send("tag", typed("3.0.2"))).detail, /an app cannot be published/);
});

test("an archive cannot pass for another package or be larger than it may", async () => {
  const other = tarGz(tarEntry(".atto.pkg.toml", '[package]\nname = "@other.net.http"\n'));
  assert.match((await send("file", { file: other, ...typed("6.0.0") })).detail, /name of another package/);
  assert.match((await send("file", { file: tarGz(tarEntry("../a", "x")), ...typed("6.0.0") })).detail, /unsafe name/);
  assert.equal((await send("file", { file: new Uint8Array(10 * 1024 * 1024 + 1), ...typed("6.0.0") })).error, "artifact_too_large");
  assert.equal((await send("file", { file: new Uint8Array(11 * 1024 * 1024), ...typed("6.0.0") })).error, "artifact_too_large");
  for (const wrong of [{ name: "HTTP" }, { version: "a/b" }, { project: "a.b" }]) {
    assert.equal((await send("file", { file: zip("a", "x"), ...typed("6.0.0"), ...wrong })).error, "invalid_form", JSON.stringify(wrong));
  }
  for (const missing of ["tag", "name", "version", "repository", "file"]) {
    assert.equal((await send("file", { file: zip("a", "x"), ...typed("6.0.0"), [missing]: "" })).error, "invalid_form", missing);
  }
  assert.equal((await send("nowhere", typed("6.0.0"))).error, "invalid_form");
});

test("the website is held to the same limits as the command line", async () => {
  await db.prepare("INSERT INTO uploads (id, user_id, at, size) SELECT value, 'ana', unixepoch(), 1 FROM json_each('[1,2,3,4,5]')").run();
  const answer = await send("file", { file: zip("a.txt", "a"), ...typed("9.0.0") });
  assert.deepEqual([answer.status, answer.error], [429, "version_limit"]);
  // "60 minutes" when a second has passed since the uploads.
  assert.match(answer.detail, /^one account may publish 5 versions in 1 hour\. Try again in (1 hour|60 minutes)$/);
  assert.equal(await db.prepare("SELECT 1 FROM versions WHERE version = '9.0.0'").first(), null);
});

test("a moved Git tag cannot silently replace the requested source or the published artifact", async () => {
  const tag = "release/v8";
  const ref = "https://api.github.com/repos/acme/http/commits/tags/release%2Fv8";
  const archive = (id) => `https://codeload.github.com/acme/http/tar.gz/${id}`;
  const fields = { ...typed("8.0.0"), tag, expected_commit: COMMIT.toUpperCase() };
  answers.set(ref, COMMIT);
  answers.set(archive(COMMIT), tarGz(tarEntry("http-c/src/lib.js", "original"), tarEntry("http-c/.jj/repo/config", "omit")));
  assert.equal((await send("tag", fields)).status, 201);
  const before = await document("8.0.0");
  assert.equal(before.vcs_commit, COMMIT);
  assert.equal(before.vcs_tag, tag);
  const moved = "d".repeat(40);
  answers.set(ref, moved);
  answers.set(archive(moved), tarGz(tarEntry("http-d/src/lib.js", "replacement")));
  const refused = await send("tag", { ...fields, version: "8.0.1" });
  assert.equal(refused.status, 422);
  assert.match(refused.detail, /expected commit/);
  assert.ok(!asked.includes(archive(moved)));
  assert.equal((await send("tag", { ...fields, expected_commit: moved })).error, "version_already_published");
  assert.deepEqual(await document("8.0.0"), before);
  const { files } = await stored("8.0.0");
  assert.equal(files.get("pkg/src/lib.js"), "original");
  assert.ok(!files.has("pkg/.jj/repo/config"));
  assert.equal(await db.prepare("SELECT 1 FROM versions WHERE version = '8.0.1'").first(), null);
});
