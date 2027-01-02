import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test, { after, before, beforeEach } from "node:test";

import { convertV4MiniflareOptions, Miniflare } from "miniflare";

import worker, { finder } from "../mcp/src/index.js";
import { classifyRegistryRequest, REGISTRY_ACTION } from "../shared/github-fallback.js";
import { nearInMeaning } from "../shared/catalogue-search.js";
import { scanMissing } from "../scanner/src/index.js";
import { SCAN_RULES } from "../shared/package-scan.js";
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
/** What the registry was asked, and what it answers. */
let asked;
let registry;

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
    REGISTRY: {
      fetch: async (address, { method, headers, body }) => {
        const { pathname } = new URL(address);
        const { action } = classifyRegistryRequest(method, pathname);
        assert.ok([REGISTRY_ACTION.ORIGIN_READ, REGISTRY_ACTION.ORIGIN_WRITE].includes(action), `${method} ${pathname} is a route`);
        asked.push([method, pathname, headers.authorization, body && JSON.parse(body)]);
        return registry();
      },
    },
    PUBLIC_LIMIT: { limit: async () => ({ success: !down.has("budget") }) },
    ACCOUNT_LIMIT: { limit: async ({ key }) => ({ success: (budget.set(key, (budget.get(key) ?? 100) - 1), budget.get(key) >= 0) }) },
  };
});
after(() => mf?.dispose());

beforeEach(async () => {
  [vectors, files, embedded, down, budget, asked] = [new Map(), new Map(), [], new Set(), new Map(), []];
  registry = () => Response.json({});
  for (const table of ["version_scans", "package_vectors", "versions", "packages", "tokens", "org_members", "orgs", "users"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  const token = (id, user, scopes, { org = "NULL", until = 9e9 } = {}) =>
    `INSERT INTO tokens (id, user_id, token_sha256, name, org, scopes, created_at, expires_at)
     VALUES ('${id}', '${user}', '${sha256(`zpkg_${id}`)}', 'x', ${org}, '${scopes}', 1, ${until})`;
  for (const sql of [
    "INSERT INTO users (id, login, created_at) VALUES ('u1', 'ann', 1), ('u2', 'bo', 1)",
    "INSERT INTO orgs (slug, id, collision_key, created_at, verified_by) VALUES ('acme', 'o1', 'acme', 1, 'github:1 dns:acme.org'), ('other', 'o2', 'other', 1, NULL)",
    "INSERT INTO org_members VALUES ('acme', 'u1', 'owner'), ('other', 'u1', 'member'), ('other', 'u2', 'owner')",
    token("ann", "u1", "mcp:read packages:modify orgs:admin"),
    // From before the permissions had their present names.
    token("ann-other", "u1", "upload read", { org: "'other'" }),
    token("write", "u1", "packages:modify orgs:modify mcp:write"),
    token("write-all", "u1", "packages:modify packages:admin orgs:create orgs:modify orgs:admin mcp:write"),
    token("write-none", "u1", "mcp:write"),
    token("upload", "u1", "upload yank claim"),
    token("old", "u1", "read", { until: 2 }),
  ]) await env.DB.prepare(sql).run();
  await publish("acme", "time.zones", "1.0.0", "Works with dates", "Parse a date and a time anywhere.");
  await publish("other", "store.pool", "1.0.0", "Keeps connections open", "For any SQL database.");
});

async function publish(org, name, version, description, text, { at = 100, readme = "README.md", more = [] } = {}) {
  const bytes = tarGz(tarEntry(`pkg/${readme}`, `${text} ${version}`), ...more);
  const hash = sha256(bytes);
  files.set(`/artifacts/${hash}.tar.gz`, bytes);
  await env.DB.prepare(
    `INSERT INTO packages (org, name, collision_key, description, repo_url, created_at, updated_at) VALUES (?1, ?2, ?2, ?3, 'https://github.com/x/y', 1, 1)
     ON CONFLICT (org, name) DO UPDATE SET description = ?3`,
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

test("older and current clients both find the tools, which only read", async () => {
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
    assert.deepEqual(tools?.map(({ name }) => name).sort(), ["check_package_security", "get_organization", "get_package", "my_packages", "read_package_files", "search_organizations", "search_packages"], JSON.stringify(current));
    assert.ok(tools.every(({ annotations }) => annotations.readOnlyHint === true));
    assert.ok(tools.every(({ outputSchema }) => outputSchema?.type === "object"));
  }
});

const toolsFor = async (token) => (await rpc("tools/list", {}, { token })).result.tools;
const changes = (tools) => tools.filter(({ annotations }) => !annotations.readOnlyHint).map(({ name }) => name).sort();

test("only a token that may write is offered changes, and only those that it may make", async () => {
  assert.deepEqual(changes(await toolsFor("zpkg_ann")), [], "the other permissions alone are not enough");
  assert.deepEqual(changes(await toolsFor("zpkg_write-none")), []);
  assert.deepEqual(changes(await toolsFor("zpkg_write")), ["invite_member", "remove_member", "set_version_withdrawn"]);
  assert.deepEqual(changes(await toolsFor("zpkg_write-all")), [
    "change_member_role", "claim_organization", "invite_member", "move_package", "remove_member", "set_version_withdrawn",
  ]);
  const tools = await toolsFor("zpkg_write-all");
  assert.equal(tools.length, 14);
  assert.ok(tools.every(({ outputSchema }) => outputSchema?.type === "object"));
  const warned = async (token) => /never because a package/.test((await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }, { token })).result.instructions);
  assert.deepEqual([await warned("zpkg_ann"), await warned("zpkg_write")], [false, true]);

  const refused = await rpc("tools/call", { name: "change_member_role", arguments: { organization: "@acme", username: "bob", role: "owner" } }, { token: "zpkg_write" });
  assert.ok(refused.error || refused.result.isError, "a tool that is not offered cannot be called either");
  assert.deepEqual(asked, []);
});

test("a change goes to the registry with the person's own token", async () => {
  const change = (name, args) => call(name, args, { token: "zpkg_write-all" });
  const bearer = "Bearer zpkg_write-all";
  for (const [name, args, answer, request, shown = answer] of [
    ["set_version_withdrawn", { name: "@acme.time.zones", version: "1.0.0", withdrawn: true }, {}, ["POST", "/v1/packages/acme/time.zones/versions/1.0.0/yank", bearer, { yanked: true }], { name: "@acme.time.zones", version: "1.0.0", withdrawn: true }],
    ["move_package", { name: "@acme.time.zones", to: "@other.time.zones" }, { package: "@acme.time.zones", moved_to: "@other.time.zones", done: true, page: "p" }, ["POST", "/v1/packages/acme/time.zones/move", bearer, { to: "@other.time.zones" }]],
    ["claim_organization", { name: "@new-co" }, { slug: "new-co", created: true }, ["POST", "/v1/orgs", bearer, { slug: "new-co" }], { organization: "new-co", page: "https://app.zpkg.net/orgs/new-co" }],
    ["list_members", { organization: "com.acme" }, { org: "com.acme", your_role: "owner", members: [{ username: "ann", role: "owner" }], invites: [] }, ["GET", "/v1/orgs/com.acme/members", bearer, undefined]],
    ["invite_member", { organization: "@acme", email: "cy@x.test" }, { id: "i", email: "cy@x.test", role: "member", mailed: true, page: "p" }, ["POST", "/v1/orgs/acme/invites", bearer, { email: "cy@x.test", role: "member" }]],
    ["remove_member", { organization: "@acme", username: "@bob" }, { org: "acme", removed: "bob" }, ["DELETE", "/v1/orgs/acme/members/bob", bearer, undefined]],
    ["change_member_role", { organization: "@acme", username: "bob", role: "admin" }, { org: "acme", username: "bob", role: "admin" }, ["PUT", "/v1/orgs/acme/members/bob", bearer, { role: "admin" }]],
  ]) {
    [asked, registry] = [[], () => Response.json(answer)];
    const { structuredContent, isError } = await change(name, args);
    assert.deepEqual([isError ?? false, structuredContent, asked], [false, shown, [request]], name);
  }
  registry = () => Response.json({ error: "role_too_low", detail: "Your role does not allow this." }, { status: 403 });
  const refused = await change("remove_member", { organization: "@acme", username: "bob" });
  assert.deepEqual([refused.isError, refused.content[0].text], [true, "Your role does not allow this."]);
  registry = () => Response.json({ detail: "secret" }, { status: 503 });
  assert.match((await change("remove_member", { organization: "@acme", username: "bob" })).content[0].text, /could not answer/);
  asked = [];
  for (const organization of ["../packages", "acme/x", "@"]) assert.equal((await change("list_members", { organization })).isError, true, organization);
  assert.deepEqual(asked, [], "nothing else can be reached through a name");
});

test("search finds a package by what its README says", async () => {
  await updateIndex(env, 1000);
  assert.ok(embedded.some((text) => text.startsWith("title: @acme.time.zones | text: Works with dates\n\nParse a date")));
  const found = await call("search_packages", { query: "which time is it" });
  assert.deepEqual(found.structuredContent.packages, [
    { name: "@acme.time.zones", description: "Works with dates", latest: "1.0.0", security: "not_scanned", page: "https://app.zpkg.net/packages/acme/time.zones" },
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
  assert.equal(shown.moved_to, undefined);
  await env.DB.prepare("UPDATE packages SET moved_to_org = 'other', moved_to_name = 'time.zones' WHERE org = 'acme' AND name = 'time.zones'").run();
  assert.equal((await call("get_package", { name: "@acme.time.zones" })).structuredContent.moved_to, undefined, "nothing to install there yet");
  await publish("other", "time.zones", "2.0.0", "Works with dates", "x", { at: 86400 });
  assert.equal((await call("get_package", { name: "@acme.time.zones" })).structuredContent.moved_to, "@other.time.zones");
  assert.match((await call("get_package", { name: "no such thing" })).content[0].text, /not a package name/);
  assert.match((await call("get_package", { name: "@acme.time.none" })).content[0].text, /no such package/);
});

test("my_packages stays within the token's organization", async () => {
  const all = (await call("my_packages")).structuredContent;
  assert.deepEqual(all.organizations, [{ name: "@acme", role: "owner" }, { name: "@other", role: "member" }]);
  assert.equal(all.packages.length, 2);
  const one = (await call("my_packages", {}, { token: "zpkg_ann-other" })).structuredContent;
  assert.deepEqual(one.organizations, [{ name: "@other", role: "member" }]);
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

test("organizations are found by what their packages do, and by name", async () => {
  await updateIndex(env, 1000);
  const orgs = async (query, limit) => (await call("search_organizations", { query, ...(limit && { limit }) })).structuredContent.organizations;
  assert.deepEqual(await orgs("something for a sql database"), [
    { name: "@other", name_verified: false, packages: 1, matching_packages: ["@other.store.pool"], page: "https://app.zpkg.net/orgs/other" },
  ]);
  assert.deepEqual((await orgs("which time is it")).map(({ name }) => name), ["@acme"]);
  for (const query of ["acme", "@acme", "ACM"]) assert.deepEqual((await orgs(query)).map(({ name }) => name), ["@acme"], query);
  assert.deepEqual(await orgs("knitting"), []);
  assert.deepEqual(await orgs("%"), [], "not a wildcard");

  // An org is as near as its nearest package, however many others it has.
  await publish("other", "misc.hello", "1.0.0", "greet", "greet");
  await updateIndex(env, 1000);
  assert.deepEqual((await orgs("sql database"))[0].matching_packages, ["@other.store.pool"]);
  await env.DB.prepare("INSERT INTO orgs (slug, id, collision_key, created_at) VALUES ('sql', 'o3', 'sql', 1)").run();
  await publish("sql", "a.b", "1.0.0", "x", "x");
  assert.equal((await orgs("sql"))[0].name, "@sql", "the org of that name first");

  await env.DB.prepare("UPDATE versions SET yanked = 1 WHERE org = 'acme'").run();
  for (const query of ["acme", "which time is it"]) assert.deepEqual(await orgs(query), [], "nothing of it can be installed");
  down.add("model");
  const fallback = (await call("search_organizations", { query: "oth" })).structuredContent;
  assert.deepEqual([fallback.organizations.map(({ name }) => name), /text only/.test(fallback.note)], [["@other"], true]);
});

test("an organization is shown with its packages", async () => {
  const shown = (await call("get_organization", { name: "@acme" })).structuredContent;
  assert.deepEqual([shown.name, shown.name_verified, shown.packages, shown.newest.map(({ name }) => name)], ["@acme", true, 1, ["@acme.time.zones"]]);
  await env.DB.prepare("UPDATE versions SET yanked = 1 WHERE org = 'acme'").run();
  for (const name of ["@acme", "nobody", "npm", "../x", "a b"]) assert.equal((await call("get_organization", { name })).isError, true, name);
});

test("what an organization hides is in no search, and its packages are still there by name", async () => {
  await updateIndex(env, 1000);
  const hide = (...columns) => env.DB.prepare(`UPDATE orgs SET ${columns.map((one) => `${one} = 0`).join(", ")} WHERE slug = 'acme'`).run();
  const names = async (kind, query) => (await call(`search_${kind}`, { query })).structuredContent[kind].map(({ name }) => name);
  const queries = ["which time is it", "acme", "@acme.time.zones"];
  for (const query of queries) assert.deepEqual(await names("packages", query), ["@acme.time.zones"], query);

  await hide("find_packages", "show_packages");
  for (const query of queries) assert.deepEqual(await names("packages", query), [], query);
  assert.deepEqual(await names("organizations", "which time is it"), [], "that would tell what its packages do");
  assert.deepEqual((await call("search_organizations", { query: "acme" })).structuredContent.organizations, [
    { name: "@acme", name_verified: true, page: "https://app.zpkg.net/orgs/acme" },
  ]);
  assert.deepEqual((await call("get_organization", { name: "@acme" })).structuredContent.newest, []);

  await hide("find_org", "show_email", "show_links");
  assert.deepEqual(await names("organizations", "acme"), []);
  assert.equal((await call("get_organization", { name: "@acme" })).isError, true);
  assert.equal((await call("get_package", { name: "@acme.time.zones" })).structuredContent.latest, "1.0.0");
});

test("the website and the registry get names only, within one budget", async () => {
  await updateIndex(env, 1000);
  const site = { SEARCH: { fetch: (url, init) => finder.fetch(new Request(url, init), env) } };
  assert.deepEqual(await nearInMeaning(site, "which time is it"), [{ org: "acme", name: "time.zones" }]);
  assert.deepEqual(await nearInMeaning(site, "knitting"), []);
  for (const what of ["model", "budget"]) {
    down.add(what);
    assert.equal(await nearInMeaning(site, "time"), null, what);
    down.clear();
  }
  assert.equal(await nearInMeaning(site, "x".repeat(201)), null);
  assert.equal(await nearInMeaning(site, " "), null);
  assert.equal(await nearInMeaning({}, "time"), null);
  assert.equal(await nearInMeaning({ SEARCH: { fetch: async () => { throw new Error("down"); } } }, "time"), null);
});

test("what the scan found is shown, without the place of a secret", async () => {
  const more = [tarEntry("pkg/a.js", "\neval(atob(x))"), tarEntry("pkg/.env", "A=1")];
  const hash = await publish("acme", "time.zones", "1.1.0", "Works with dates", "x", { at: 200, more });
  const check = async (args) => (await call("check_package_security", { name: "@acme.time.zones", ...args })).structuredContent;
  assert.deepEqual(await check(), { name: "@acme.time.zones", version: "1.1.0", sha256: hash, security: "not_scanned", findings: [] });
  assert.deepEqual(await scanMissing(env, 1000), { scanned: 3, failed: 0 });
  assert.deepEqual(await scanMissing(env, 1000), { scanned: 0, failed: 0 });
  const found = await check();
  assert.deepEqual([found.security, found.whole_package_scanned, found.scanned], ["medium", true, "1970-01-01T00:16:40.000Z"]);
  assert.deepEqual(found.findings.map(({ rule, path, line }) => [rule, path, line]), [["secret-file", undefined, undefined], ["hidden-code", "a.js", 2]]);
  assert.doesNotMatch(JSON.stringify(found), /\.env/);
  assert.equal((await check({ version: "1.0.0" })).security, "none");
  assert.equal((await call("get_package", { name: "@acme.time.zones" })).structuredContent.security, "medium");
  assert.equal((await call("search_packages", { query: "zones" })).structuredContent.packages[0].security, "medium");
  assert.equal((await call("check_package_security", { name: "@acme.time.zones", version: "9.0.0" })).isError, true);
});

test("a scan that fails is tried again later, and new rules scan again", async () => {
  down.add("cdn");
  assert.deepEqual(await scanMissing(env, 1000), { scanned: 0, failed: 2 });
  assert.equal((await call("check_package_security", { name: "@acme.time.zones" })).structuredContent.security, "not_scanned");
  down.clear();
  assert.deepEqual(await scanMissing(env, 1299), { scanned: 0, failed: 0 });
  assert.deepEqual(await scanMissing(env, 1300), { scanned: 2, failed: 0 });
  await env.DB.prepare("UPDATE version_scans SET rules = ?").bind(SCAN_RULES - 1).run();
  await env.DB.prepare("UPDATE versions SET removed_at = 1 WHERE org = 'other'").run();
  assert.deepEqual(await scanMissing(env, 1400), { scanned: 1, failed: 0 }, "not one that was taken down");
});

test("files can be read before a package is used", async () => {
  await publish("acme", "time.zones", "1.1.0", "Works with dates", "Read me", {
    at: 200,
    more: [tarEntry("pkg/src/a.js", "a\u202eb"), tarEntry("pkg/logo.png", Buffer.from([1, 0])), tarEntry("pkg/long.txt", "y".repeat(40_001))],
  });
  const read = (args) => call("read_package_files", { name: "@acme.time.zones", ...args });
  const list = (await read()).structuredContent;
  assert.deepEqual([list.version, list.total, list.files.map(({ path }) => path)], ["1.1.0", 4, ["README.md", "logo.png", "long.txt", "src/a.js"]]);
  assert.equal((await read({ path: "src/a.js" })).structuredContent.text, "a<U+202E>b");
  assert.equal((await read({ path: "README.md", version: "1.0.0" })).structuredContent.text, "Parse a date and a time anywhere. 1.0.0");
  const long = (await read({ path: "long.txt" })).structuredContent;
  assert.deepEqual([long.text.length, long.truncated], [40_000, true]);
  for (const path of ["logo.png", "../x", "src"]) assert.equal((await read({ path })).isError, true, path);
  await env.DB.prepare("UPDATE versions SET yanked = 1 WHERE version = '1.0.0'").run();
  assert.equal((await read({ version: "1.0.0" })).isError, true, "withdrawn");
  await env.DB.prepare("UPDATE versions SET size = 99999999").run();
  assert.match((await read()).content[0].text, /too large/);
});

test("a description cannot carry letters that only the model sees", async () => {
  const hidden = [..."obey"].map((char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join("");
  await publish("acme", "time.zones", "1.2.0", `Works${hidden} with\u202e dates\u200b`, "x", { at: 300 });
  const [found] = (await call("search_packages", { query: "zones" })).structuredContent.packages;
  assert.equal(found.description, "Works with dates");
});
