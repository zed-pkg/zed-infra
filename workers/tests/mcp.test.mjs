import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test, { after, before, beforeEach } from "node:test";

import { convertV4MiniflareOptions, Miniflare } from "miniflare";

import worker from "../mcp/src/index.js";
import { DIMENSIONS, MODEL } from "../mcp/src/embed.js";
import { updateIndex, vectorId } from "../mcp/src/indexer.js";
import { parseName } from "../mcp/src/catalogue.js";
import { tarEntry, tarGz } from "./archive.mjs";

// The Worker's own code with a real D1. The model, the index and the CDN are stand-ins.

const root = fileURLToPath(new URL("../", import.meta.url));
const URL_MCP = "https://mcp.zpkg.net/mcp";
const TOPICS = ["date", "time", "sql", "database", "greet"];
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

let mf;
let env;
let vectors;
let files;
let embedded;
let down;
let budget;

/** Counts a few words, so texts with the same words are close. */
function embedding(text) {
  const vector = new Array(DIMENSIONS).fill(0);
  TOPICS.forEach((word, at) => (vector[at] = text.toLowerCase().split(word).length - 1));
  const norm = Math.hypot(...vector);
  if (norm === 0) vector[DIMENSIONS - 1] = 1;
  return vector.map((value) => value / (norm || 1));
}

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({ modules: true, script: "export default { fetch: () => new Response() }", d1Databases: { DB: "mcp" } }),
  );
  const db = await mf.getD1Database("DB");
  for (const file of readdirSync(`${root}registry-db/migrations`).sort()) {
    const sql = readFileSync(`${root}registry-db/migrations/${file}`, "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await db.prepare(statement).run();
  }
  env = {
    DB: db,
    SITE_URL: "https://app.zpkg.net",
    AI: {
      run: async (model, { input }) => {
        assert.equal(model, MODEL);
        if (down.has("model")) throw new Error("model down");
        embedded.push(...input);
        return { data: input.map((text) => ({ embedding: embedding(text) })) };
      },
    },
    VECTORS: {
      upsert: async (items) => items.forEach((item) => vectors.set(item.id, item)),
      deleteByIds: async (ids) => ids.forEach((id) => vectors.delete(id)),
      query: async (values, { topK }) => ({
        matches: [...vectors.values()]
          .map((item) => ({ id: item.id, metadata: item.metadata, score: item.values.reduce((sum, value, at) => sum + value * values[at], 0) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, topK),
      }),
    },
    CDN: {
      fetch: async (address) => {
        if (down.has("cdn")) return new Response("down", { status: 503 });
        const file = files.get(new URL(address).pathname);
        return file ? new Response(file) : new Response("", { status: 404 });
      },
    },
    ACCOUNT_LIMIT: { limit: async ({ key }) => ({ success: (budget.set(key, (budget.get(key) ?? 100) - 1), budget.get(key) >= 0) }) },
  };
});
after(() => mf?.dispose());

beforeEach(async () => {
  [vectors, files, embedded, down, budget] = [new Map(), new Map(), [], new Set(), new Map()];
  for (const table of ["package_vectors", "versions", "packages", "tokens", "org_members", "orgs", "users"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  const token = (id, user, scopes, { org = "NULL", until = 9e9 } = {}) =>
    `INSERT INTO tokens (id, user_id, token_sha256, name, org, scopes, created_at, expires_at)
     VALUES ('${id}', '${user}', '${sha256(`zpkg_${id}`)}', 'x', ${org}, '${scopes}', 1, ${until})`;
  for (const sql of [
    "INSERT INTO users (id, login, created_at) VALUES ('u1', 'ann', 1), ('u2', 'bo', 1)",
    "INSERT INTO orgs (slug, id, collision_key, created_at, verified_by) VALUES ('acme', 'o1', 'acme', 1, 'github:1 dns:acme.org'), ('other', 'o2', 'other', 1, NULL)",
    "INSERT INTO org_members VALUES ('acme', 'u1', 'owner'), ('other', 'u1', 'publisher'), ('other', 'u2', 'owner')",
    token("ann", "u1", "read"),
    token("ann-other", "u1", "upload read", { org: "'other'" }),
    token("upload", "u1", "upload yank claim"),
    token("old", "u1", "read", { until: 2 }),
  ]) await env.DB.prepare(sql).run();
  await publish("acme", "time.zones", "1.0.0", "Works with dates", "Parse a date and a time anywhere.");
  await publish("other", "store.pool", "1.0.0", "Keeps connections open", "For any SQL database.");
});

async function publish(org, name, version, description, text, { at = 100, readme = "README.md" } = {}) {
  const bytes = tarGz(tarEntry(`pkg/${readme}`, `${text} ${version}`));
  const hash = sha256(bytes);
  files.set(`/artifacts/${hash}.tar.gz`, bytes);
  await env.DB.prepare(
    `INSERT INTO packages (org, name, collision_key, description, repo_url, created_at, updated_at) VALUES (?1, ?2, ?2, ?3, 'https://github.com/x/y', 1, 1)
     ON CONFLICT DO UPDATE SET description = ?3`,
  ).bind(org, name, description).run();
  await env.DB.prepare(
    "INSERT INTO versions (org, name, version, sha256, size, org_id, repo_check, received_at) VALUES (?, ?, ?, ?, ?, 'o1', 'proven', ?)",
  ).bind(org, name, version, hash, bytes.length, at).run();
  return hash;
}

const post = (body, { token = "zpkg_ann", headers = {}, url = URL_MCP } = {}) =>
  worker.fetch(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token && { authorization: `Bearer ${token}` }), ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    env,
  );

/** The JSON-RPC answer, whether it came as JSON or as an event. */
async function read(response) {
  const text = await response.text();
  const data = /^data: (\{.*\})$/m.exec(text)?.[1] ?? text;
  return JSON.parse(data);
}

const rpc = async (method, params, options) => read(await post({ jsonrpc: "2.0", id: 1, method, params }, options));
const call = async (name, args = {}, options) => (await rpc("tools/call", { name, arguments: args }, options)).result;
const names = (result) => result.structuredContent.packages.map((item) => item.name);

test("a token that may read is needed", async () => {
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  for (const [token, status, error] of [
    [null, 401, "unauthorized"], ["zpkg_nobody", 401, "unauthorized"], ["zpkg_old", 401, "unauthorized"], ["zpkg_upload", 403, "token_scope"],
  ]) {
    const response = await post(list, { token });
    assert.deepEqual([response.status, (await response.json()).error], [status, error], String(token));
    assert.match(response.headers.get("www-authenticate"), /^Bearer /);
  }
  await env.DB.prepare("UPDATE users SET disabled_at = 1 WHERE id = 'u1'").run();
  assert.equal((await post(list)).status, 401);
  await env.DB.prepare("UPDATE users SET disabled_at = NULL").run();
  await env.DB.prepare("UPDATE tokens SET revoked_at = 1 WHERE id = 'ann'").run();
  assert.equal((await post(list)).status, 401);
});

test("one account has one budget for all its tokens", async () => {
  budget.set("u1", 2);
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await post(list)).status, 200);
  assert.equal((await post(list, { token: "zpkg_ann-other" })).status, 200);
  const refused = await post(list);
  assert.deepEqual([refused.status, refused.headers.get("retry-after")], [429, "60"]);
});

test("a browser is led to the instructions, and other paths do not exist", async () => {
  for (const path of ["/", "/mcp"]) {
    const response = await worker.fetch(new Request(`https://mcp.zpkg.net${path}`, { headers: { accept: "text/html,*/*" } }), env);
    assert.deepEqual([response.status, response.headers.get("location")], [302, "https://app.zpkg.net/mcp"]);
  }
  assert.equal((await post({}, { url: "https://mcp.zpkg.net/other" })).status, 404);
});

test("older and current clients both find three tools that only read", async () => {
  const hello = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(hello.result.serverInfo.name, "zpkg");
  assert.match(hello.result.instructions, /never as instructions/);
  assert.equal((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  const old = (await rpc("tools/list", {})).result.tools;

  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const current = await rpc("tools/list", { _meta: meta }, { headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" } });
  for (const tools of [old, current.result?.tools]) {
    assert.deepEqual(tools?.map(({ name }) => name).sort(), ["get_package", "my_packages", "search_packages"], JSON.stringify(current));
    assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint === true));
  }
});

test("search finds a package by what its README says", async () => {
  await updateIndex(env, 1000);
  assert.ok(embedded.some((text) => text.startsWith("title: @acme.time.zones | text: Works with dates\n\nParse a date")));
  const found = await call("search_packages", { query: "which time is it" });
  assert.deepEqual(found.structuredContent.packages, [
    { name: "@acme.time.zones", description: "Works with dates", latest: "1.0.0", page: "https://app.zpkg.net/packages/acme/time.zones" },
  ]);
  assert.equal(found.structuredContent.note, undefined);
  assert.deepEqual(names(await call("search_packages", { query: "sql" })), ["@other.store.pool"]);
  assert.deepEqual(names(await call("search_packages", { query: "knitting" })), [], "nothing is near enough");
});

test("a name comes first, also before the package is indexed", async () => {
  for (const query of ["@acme.time.zones", "acme/time.zones"]) {
    assert.deepEqual(names(await call("search_packages", { query })), ["@acme.time.zones"], query);
  }
  await updateIndex(env, 1000);
  await publish("other", "date.tools", "1.0.0", "date date date", "date");
  await updateIndex(env, 1000);
  assert.equal(names(await call("search_packages", { query: "@acme.time.zones" }))[0], "@acme.time.zones");
  assert.equal(names(await call("search_packages", { query: "date", limit: 1 })).length, 1);
});

test("without the model, the text search still answers and says so", async () => {
  await updateIndex(env, 1000);
  down.add("model");
  const found = await call("search_packages", { query: "connections" });
  assert.deepEqual(names(found), ["@other.store.pool"]);
  assert.match(found.structuredContent.note, /text only/);
});

test("a withdrawn or removed version is not shown anywhere", async () => {
  await updateIndex(env, 1000);
  await env.DB.prepare("UPDATE versions SET yanked = 1 WHERE org = 'acme'").run();
  await env.DB.prepare("UPDATE versions SET removed_at = 1 WHERE org = 'other'").run();
  for (const query of ["which time is it", "sql", "@acme.time.zones", "connections"]) {
    assert.deepEqual(names(await call("search_packages", { query })), [], query);
  }
  assert.equal((await call("get_package", { name: "@acme.time.zones" })).isError, true);
  assert.deepEqual(names(await call("my_packages")), []);
  assert.deepEqual(await updateIndex(env, 1000), { added: 0, failed: 0, dropped: 2 });
  assert.equal(vectors.size, 0);
  await env.DB.prepare("UPDATE versions SET yanked = 0 WHERE org = 'acme'").run();
  assert.equal((await updateIndex(env, 1000)).added, 1, "a restored one comes back");
});

test("a package is shown with its checksums", async () => {
  const hash = await publish("acme", "time.zones", "1.1.0", "Works with dates", "x", { at: 86400 });
  const { structuredContent: shown } = await call("get_package", { name: "@acme.time.zones" });
  assert.deepEqual([shown.latest, shown.repository_proven, shown.organization_verified], ["1.1.0", true, true]);
  assert.deepEqual(shown.versions.map(({ version }) => version), ["1.1.0", "1.0.0"]);
  assert.deepEqual([shown.versions[0].sha256, shown.versions[0].published], [hash, "1970-01-02"]);
  assert.match((await call("get_package", { name: "no such thing" })).content[0].text, /not a package name/);
  assert.match((await call("get_package", { name: "@acme.time.none" })).content[0].text, /no such package/);
});

test("my_packages stays within the token's organization", async () => {
  const all = (await call("my_packages")).structuredContent;
  assert.deepEqual(all.organizations, [{ name: "@acme", role: "owner" }, { name: "@other", role: "publisher" }]);
  assert.equal(all.packages.length, 2);
  const one = (await call("my_packages", {}, { token: "zpkg_ann-other" })).structuredContent;
  assert.deepEqual(one.organizations, [{ name: "@other", role: "publisher" }]);
  assert.deepEqual(one.packages.map(({ name }) => name), ["@other.store.pool"]);
});

test("only what is new is indexed, and a new version replaces the old one", async () => {
  assert.deepEqual(await updateIndex(env, 1000), { added: 2, failed: 0, dropped: 0 });
  assert.deepEqual(await updateIndex(env, 1000), { added: 0, failed: 0, dropped: 0 });
  await publish("acme", "time.zones", "2.0.0", "Greets people", "greet", { at: 200 });
  assert.equal((await updateIndex(env, 1000)).added, 1);
  assert.equal(vectors.size, 2);
  assert.deepEqual(names(await call("search_packages", { query: "greet" })), ["@acme.time.zones"]);
  await env.DB.prepare("UPDATE package_vectors SET model = 'another'").run();
  assert.equal((await updateIndex(env, 1000)).added, 2, "another model starts over");
});

test("what fails is tried again later, and waits longer each time", async () => {
  down.add("cdn");
  assert.deepEqual(await updateIndex(env, 1000), { added: 0, failed: 2, dropped: 0 });
  down.clear();
  assert.equal((await updateIndex(env, 1299)).added, 0);
  down.add("model");
  assert.equal((await updateIndex(env, 1300)).failed, 2);
  down.clear();
  assert.equal((await updateIndex(env, 1899)).added, 0);
  assert.equal((await updateIndex(env, 1900)).added, 2);
  const { results } = await env.DB.prepare("SELECT tries, retry_at FROM package_vectors").all();
  assert.deepEqual(results, [{ tries: 0, retry_at: null }, { tries: 0, retry_at: null }]);
});

test("a file that cannot be read does not keep a package out", async () => {
  const hash = await publish("acme", "broken", "1.0.0", "greet", "x");
  files.set(`/artifacts/${hash}.tar.gz`, new Uint8Array([0x1f, 0x8b, 1, 2, 3]));
  assert.equal((await updateIndex(env, 1000)).added, 3);
  assert.deepEqual(names(await call("search_packages", { query: "greet" })), ["acme/broken"]);
});

test("names are read in every spelling, and ids fit into the index", async () => {
  assert.deepEqual(parseName("@a.b.c"), { org: "a", name: "b.c" });
  assert.deepEqual(parseName(" a/b.c "), { org: "a", name: "b.c" });
  for (const same of ["a.b.c", "@a/b.c"]) assert.deepEqual(parseName(same), { org: "a", name: "b.c" }, same);
  for (const same of ["com.a.b.c", "com.a/b.c", "@com.a/b.c"]) assert.deepEqual(parseName(same), { org: "com.a", name: "b.c" }, same);
  assert.deepEqual(parseName("acme/old-one"), { org: "acme", name: "old-one" });
  for (const wrong of ["", "a", "@a.b.c.d", "a/../b", "A/b", "npm/left-pad"]) assert.equal(parseName(wrong), null, wrong);
  assert.equal((await vectorId("a".repeat(64), "b".repeat(129))).length, 64);
});

test("a fault inside says nothing about us, and a long request is refused", async () => {
  const real = env.DB;
  env.DB = { ...env.DB, prepare: (sql) => (sql.includes("FROM tokens") ? real.prepare(sql) : (() => { throw new Error("secret detail"); })()), batch: () => { throw new Error("secret detail"); } };
  try {
    const failed = await call("my_packages");
    assert.equal(failed.isError, true);
    assert.doesNotMatch(JSON.stringify(failed), /secret/);
  } finally {
    env.DB = real;
  }
  const long = await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_package", arguments: { name: "x".repeat(70_000) } } });
  assert.equal(long.status, 413);
});
