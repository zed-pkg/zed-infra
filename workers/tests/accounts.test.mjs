import { archive, tarEntry, tarGz } from "./archive.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes, generateKeyPairSync, sign } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { runInNewContext } from "node:vm";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import { crc32, deflateSync } from "node:zlib";

import { codeAt, openSecret } from "../shared/second-factor.js";
import { gift, mistakeIn, questions, refusal } from "../scripts/give-org.mjs";
import { crawlModules } from "./crawl-modules.mjs";
import { device } from "./passkey-device.mjs";

// The real Workers in workerd, sharing one real D1 and R2. Only the services they ask are faked.

const root = fileURLToPath(new URL("../", import.meta.url));
const OPERATOR = "operator-token-for-tests";
const TOTP_KEY = Buffer.alloc(32, 7).toString("base64");
const SITE = "https://app.zpkg.net";
const AUTH = "https://auth.zpkg.net";
const REGISTRY = "https://registry.zpkg.net";

let mf;
let db;
/** What GitHub says about the person who signs in. `email` is their main address. */
let profile;
/** What the other providers say: GitLab's and Google's claims, Atlassian's profile, Bitbucket's workspaces. */
const claims = {};
/** TXT records by host name, and files by address. */
const txt = new Map();
const files = new Map();
/** What GitHub says about the person's organizations, by page, and what was given back. */
let memberships = [];
const givenBack = [];
/** What each `/owner/repo` says in its verification file. */
const controlFiles = new Map();
/** GitHub accounts that can be looked up by name. */
/** Runs once, while an upload waits for the repository check. */
let duringUpload = null;

const TOKENS = {
  "https://github.com/login/oauth/access_token": "gho_x",
  "https://gitlab.com/oauth/token": "glpat",
  "https://oauth2.googleapis.com/token": "ya29",
  "https://auth.atlassian.com/oauth/token": "atl",
  "https://bitbucket.org/site/oauth2/access_token": "bb",
  "https://huggingface.co/oauth/token": "hf",
};
const PROFILES = {
  "https://gitlab.com/oauth/userinfo": ["gitlab", "glpat"],
  "https://openidconnect.googleapis.com/v1/userinfo": ["google", "ya29"],
  "https://api.atlassian.com/me": ["atlassian", "atl"],
  "https://api.bitbucket.org/2.0/user/workspaces?pagelen=100&page=1": ["bitbucket", "bb"],
  "https://api.bitbucket.org/2.0/user": ["bitbucketUser", "bb"],
  "https://api.bitbucket.org/2.0/user/emails?pagelen=100": ["bitbucketEmails", "bb"],
  "https://huggingface.co/oauth/userinfo": ["huggingface", "hf"],
};

async function otherServices(request, url) {
  if (TOKENS[url.href]) {
    const text = await request.text();
    const sent = url.hostname === "auth.atlassian.com" ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
    const pkce = ["github.com", "gitlab.com", "oauth2.googleapis.com", "huggingface.co"].includes(url.hostname);
    assert.equal(Boolean(sent.code_verifier), pkce, url.hostname);
    assert.equal(sent.redirect_uri, `${AUTH}/callback`);
    if (url.hostname === "bitbucket.org") assert.equal(request.headers.get("authorization"), `Basic ${btoa("id:secret")}`);
    else assert.deepEqual([sent.client_id, sent.client_secret], ["id", "secret"]);
    return Response.json(sent.code === CODE ? { access_token: TOKENS[url.href] } : { error: "bad" });
  }
  if (PROFILES[url.href]) {
    const [name, token] = PROFILES[url.href];
    assert.equal(request.headers.get("authorization"), `Bearer ${token}`);
    return claims[name] ? Response.json(claims[name]) : new Response("{}", { status: 403 });
  }
  if (["https://gitlab.com/oauth/revoke", "https://huggingface.co/oauth/revoke"].includes(url.href)) {
    givenBack.push([url.hostname.split(".")[0], new URLSearchParams(await request.text()).get("token")]);
    return Response.json({});
  }
  if (url.href.startsWith("https://gitlab.com/api/v4/groups/")) {
    const name = url.pathname.split("/").at(-1);
    return name === "hidden" ? new Response("{}", { status: 404 }) : Response.json({ id: 900 + name.length, full_path: name });
  }
  if (url.hostname === "cloudflare-dns.com") {
    assert.equal(request.headers.get("accept"), "application/dns-json");
    const records = txt.get(url.searchParams.get("name"));
    return records === "down" ? new Response("", { status: 503 }) : Response.json({ Status: records ? 0 : 3, Answer: records });
  }
  const file = files.get(url.href);
  return file instanceof Uint8Array ? new Response(file) : file && Response.redirect(file, 302);
}

const COMMIT = "c".repeat(40);
/** The repository has the tag v1.0.0 only. */
const tagAnswer = (url) => (url.pathname.endsWith("/commits/tags/v1.0.0") ? new Response(COMMIT) : new Response("{}", { status: 422 }));

/** Codes of some providers have such characters in them. */
const CODE = "4/0good+code.x~";

const modules = (entry) =>
  crawlModules(entry).map((path) => ({ type: "ESModule", path: `${root}${path}` }));

before(async () => {
  const shared = {
    modulesRoot: root,
    compatibilityDate: "2026-08-28",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "registry" },
    // The old API server is up but empty, and whatever is not listed is down.
    outboundService: async (request) => {
      const url = new URL(request.url);
      const other = await otherServices(request, url);
      if (other) return other;
      if (url.hostname === "api.zpkg.net") return new Response("{}", { status: 404 });
      if (url.hostname === "api.github.com" && url.pathname.startsWith("/repos/")) {
        const [, , owner, repo, contents] = url.pathname.split("/");
        if (contents === "commits") return tagAnswer(url);
        if (!contents) return Response.json({ id: 77, owner: { id: owner.length } });
        const meanwhile = duringUpload;
        duringUpload = null;
        await meanwhile?.();
        const file = controlFiles.get(`/${owner}/${repo}`);
        return new Response(file ?? "404", { status: file ? 200 : 404 });
      }
      if (url.hostname === "api.github.com" && url.pathname === "/user/memberships/orgs") {
        if (request.headers.get("authorization") !== "Bearer gho_x" || !memberships) return new Response("{}", { status: 403 });
        const from = (Number(url.searchParams.get("page")) - 1) * 100;
        return Response.json(memberships.slice(from, from + 100));
      }
      const what = url.href.match(/^https:\/\/api\.github\.com\/applications\/id\/(token|grant)$/)?.[1];
      if (what && request.method === "DELETE") {
        assert.equal(request.headers.get("authorization"), `Basic ${btoa("id:secret")}`);
        givenBack.push([what, (await request.json()).access_token]);
        return new Response(null, { status: 204 });
      }
      if (url.href === "https://api.github.com/user") return Response.json(profile);
      if (url.href === "https://api.github.com/user/emails?per_page=100") {
        const { id, email, verified = true, more = [`other-${id}@x.test`] } = profile;
        const others = [...more, `${id}+x@users.noreply.github.com`].map((one) => ({ email: one, primary: false, verified: true }));
        return Response.json([...others, { email: "typed@x.test", primary: false, verified: false }, ...(email ? [{ email, primary: true, verified }] : [])]);
      }
      return new Response("down", { status: 503 });
    },
  };
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.ERROR),
      workers: [
        {
          ...shared,
          name: "registry",
          modules: modules("registry-proxy/src/entry.js"),
          r2Buckets: { ARTIFACTS: "artifacts" },
          durableObjects: { ORG_LOCK: { className: "OrgLock", useSQLite: true } },
          serviceBindings: { SEARCH: { name: "mcp", entrypoint: "finder" } },
          ratelimits: { READ_LIMIT: { namespace_id: "7301", simple: { limit: 60, period: 60 } } },
          bindings: { EDGE_PUBLISH_ENABLED: "true", EDGE_PUBLISH_TOKEN: OPERATOR, REGISTRY_BACKEND: "edge", ORIGIN_URL: "" },
        },
        {
          ...shared,
          name: "accounts",
          modules: modules("accounts/src/index.js"),
          durableObjects: { ORG_LOCK: { className: "OrgLock", scriptName: "registry", useSQLite: true } },
          serviceBindings: { REGISTRY: { name: "registry", entrypoint: "site" }, SEARCH: { name: "mcp", entrypoint: "finder" }, EMAIL: { name: "mail", entrypoint: "Mail" } },
          ratelimits: { READ_LIMIT: { namespace_id: "7301", simple: { limit: 60, period: 60 } } , BROWSE_LIMIT: { namespace_id: "7305", simple: { limit: 60, period: 60 } } },
          bindings: {
            DOMAIN_MAIL_FROM: "codes@mail.test", TOTP_KEY,
            PUBLIC_URL: SITE, CALLBACK_URL: `${AUTH}/callback`, TRANSFERS_ENABLED: "true", OPERATORS: "nobody code-boss-id github:4604",
            ...Object.fromEntries(
              ["GITHUB", "GITLAB", "GOOGLE", "ATLASSIAN", "BITBUCKET", "HUGGINGFACE"].flatMap((one) => [[`${one}_CLIENT_ID`, "id"], [`${one}_CLIENT_SECRET`, "secret"]]),
            ),
          },
        },
        {
          ...shared,
          name: "accounts-as-deployed",
          modules: modules("accounts/src/index.js"),
          serviceBindings: { REGISTRY: { name: "registry", entrypoint: "site" } },
          bindings: { PUBLIC_URL: SITE, TOTP_KEY },
        },
        {
          ...shared,
          name: "app",
          modules: modules("app-proxy/src/index.js"),
          serviceBindings: { ACCOUNTS: "accounts" },
        },
        {
          // Stands in for the model and the index: a search for "near a/b c/d" is near a/b and c/d.
          name: "mcp",
          modules: true,
          compatibilityDate: "2026-08-28",
          script: `export default { fetch: () => new Response(null, { status: 404 }) };
            export const finder = { async fetch(request) {
              const { query } = await request.json();
              if (query === "down") return new Response("down", { status: 503 });
              const names = query.startsWith("near ") ? query.slice(5).split(" ") : [];
              return Response.json({ packages: names.map((one) => ({ org: one.split("/")[0], name: one.split("/")[1] })) });
            } };`,
        },
        {
          // Stands in for Cloudflare's email service.
          name: "mail",
          modules: true,
          compatibilityDate: "2026-08-28",
          script: `import { WorkerEntrypoint } from "cloudflare:workers";
            const sent = [];
            export class Mail extends WorkerEntrypoint {
              async send(message) {
                if (message.to.startsWith("hostmaster@")) throw Object.assign(new Error("no"), { code: "E_RECIPIENT_SUPPRESSED" });
                if (message.to.startsWith("broken@")) throw Object.assign(new Error("no"), { code: "E_DELIVERY_FAILED" });
                sent.push(message);
                return { messageId: "1" };
              }
            }
            export default { fetch: () => Response.json(sent.splice(0)) };`,
        },
        {
          name: "asks-registry",
          modules: true,
          compatibilityDate: "2026-08-28",
          serviceBindings: { REGISTRY: { name: "registry", entrypoint: "site" } },
          script: `export default { fetch(request, env) { return env.REGISTRY.fetch(request); } }`,
        },
        {
          // Miniflare refuses a foreign Origin header from the test itself, so
          // this stands in for the browser and sets it.
          name: "browser",
          modules: true,
          compatibilityDate: "2026-08-28",
          serviceBindings: { ACCOUNTS: "app", DEPLOYED: "accounts-as-deployed" },
          script: `export default { fetch(request, env) {
            const headers = new Headers(request.headers);
            headers.set("origin", headers.get("x-test-origin"));
            return (headers.has("x-test-deployed") ? env.DEPLOYED : env.ACCOUNTS).fetch(new Request(request, { headers }));
          } }`,
        },
      ],
    }),
  );
  db = await mf.getD1Database("DB", "registry");
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await db.prepare(statement).run();
  }
});

after(async () => {
  await mf?.dispose();
});

const call = async (worker, url, init = {}) =>
  (await mf.getWorker(worker)).fetch(url, { redirect: "manual", ...init });

const cookieFrom = (response, name) =>
  response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(";")[0];

/** Go to a provider and come back, as a browser with these cookies. */
async function visit(started, cookie = "") {
  const sent = new URL(started.headers.get("location")).searchParams;
  assert.equal(sent.get("redirect_uri"), `${AUTH}/callback`);
  const state = sent.get("state");
  const returned = await call("accounts", `${AUTH}/callback?${new URLSearchParams({ code: CODE, state, next: "https://evil.test" })}`);
  const back = `${SITE}/callback?${new URLSearchParams({ code: CODE, state })}`;
  assert.equal(returned.headers.get("location"), back);
  return call("app", back, { headers: { cookie: `${cookieFrom(started, "__Host-zpkg_login")}; ${cookie}` } });
}

let count = 0;
const present = () => Math.floor(Date.now() / 30000);
const signupCookie = (response) => cookieFrom(response, "__Host-zpkg_signup");

/** What the phone shows now for the sign-in of this cookie. An account that has an app may use it again at once. */
async function codeFor(signup) {
  const hash = createHash("sha256").update(signup.split("=")[1].split(".")[0]).digest("hex");
  const choice = JSON.parse((await db.prepare("SELECT choice FROM signups WHERE token_sha256 = ?").bind(hash).first()).choice);
  const app = await db.prepare("UPDATE authenticators SET last_step = 0 WHERE user_id = ? RETURNING secret").bind(choice.account).first();
  return codeAt(await openSecret(TOTP_KEY, (app ?? choice).secret), present());
}

/** Enters the code from the message that was sent last, where a service opens an account for the first time. */
async function enterInboxCode(signup) {
  const [message] = (await mails()).slice(-1);
  assert.match(message.text, /wants to open your account/);
  return post("/verify/email", signup, { code: message.text.match(/^\d{6}$/m)[0] });
}

/** Enters the code, and goes on past the recovery codes of a new app. */
async function enterCode(signup) {
  // An account without an app takes the code from the inbox first.
  if ((await view("/verify", signup)).headers.get("location") === "/verify/email") {
    assert.equal((await post("/verify/email/send", signup)).status, 303);
    assert.equal((await enterInboxCode(signup)).headers.get("location"), "/verify");
  }
  let entered = await post("/verify", signup, { code: await codeFor(signup) });
  if (entered.headers.get("location") === "/verify/email") {
    assert.equal(cookieFrom(entered, "__Host-zpkg_session"), undefined, "the inbox is still to come");
    entered = await enterInboxCode(signup);
  }
  const html = await entered.text();
  const next = html.match(/href="([^"]+)">I have saved them/)?.[1];
  return { status: next ? 303 : entered.status, location: next ?? entered.headers.get("location"), cookie: cookieFrom(entered, "__Host-zpkg_session"), html };
}

/** Agrees to a new account with the username on offer, or with this one. */
async function agree(signup, username) {
  const { html } = await view("/signup", signup);
  const another = html.includes('name="another"') && { another: "yes" };
  username ??= html.match(/name="username" required value="([^"]*)"/)[1] || `user-${count += 1}`;
  return post("/signup", signup, { ...another, username });
}

/** Confirms an account on the page to choose one, and enters its code. */
async function enter(signup, account) {
  let chosen = await post("/choose", signup, { account });
  if (account === "new") {
    assert.equal(chosen.headers.get("location"), "/signup");
    chosen = await agree(signup);
  }
  assert.equal(chosen.headers.get("location"), "/verify");
  assert.equal(cookieFrom(chosen, "__Host-zpkg_session"), undefined, "nobody is signed in yet");
  return enterCode(signup);
}

async function signInWith(provider, to = "") {
  const finished = await visit(await call("app", `${SITE}/login?with=${provider}${to}`));
  const signup = signupCookie(finished);
  assert.equal(cookieFrom(finished, "__Host-zpkg_session"), undefined, "a provider alone is not enough");
  if (finished.headers.get("location") === "/choose") {
    return enter(signup, (await view("/choose", signup)).html.match(/name="account" value="([\w-]+)"/)[1]);
  }
  if (finished.headers.get("location") !== "/signup") return { status: finished.status, html: await finished.text() };
  // Somebody new agrees to an account.
  assert.equal((await agree(signup)).headers.get("location"), "/verify");
  return enterCode(signup);
}

async function signIn(id, login, { to = "", email, more } = {}) {
  profile = { id, login, email, ...(more && { more }) };
  const { status, location, cookie } = await signInWith("github", to && `&to=${to}`);
  assert.equal(status, 303);
  assert.equal(location, ({ orgs: "/orgs", transfers: "/transfers", account: "/account" })[to] ?? "/");
  return cookie;
}

/** A signed-in person shows their accounts at a provider. */
async function show(provider, cookie) {
  const finished = await visit(await call("app", `${SITE}/show?with=${provider}`, { headers: { cookie } }), cookie);
  return { status: finished.status, location: finished.headers.get("location"), html: await finished.text() };
}

/** The Origin that a browser sends with a form on our own page. */
async function formOrigin(cookie) {
  const policy = (await call("app", `${SITE}/`, { headers: { cookie } })).headers.get("referrer-policy");
  return policy === "no-referrer" ? "null" : SITE;
}

const post = async (path, cookie, fields = {}, origin) => {
  origin ??= await formOrigin(cookie);
  const body = new URLSearchParams(
    Object.entries(fields).flatMap(([name, value]) => [value].flat().map((one) => [name, one])),
  ).toString();
  return call("browser", `${SITE}${path}`, {
    method: "POST",
    body,
    headers: {
      cookie,
      "x-test-origin": origin,
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(body.length),
    },
  });
};

/** The first address of the account that is signed in with this cookie. */
const addressOf = async (cookie) =>
  (await db
    .prepare(`SELECT e.email FROM sessions s JOIN identities i ON i.user_id = s.user_id JOIN identity_emails e ON e.provider = i.provider AND e.subject = i.subject
      WHERE s.token_sha256 = ? ORDER BY e.is_main DESC, e.email LIMIT 1`)
    .bind(createHash("sha256").update(cookie.slice(cookie.indexOf("=") + 1)).digest("hex"))
    .first())?.email;
const claimHere = async (cookie, org) => post("/orgs", cookie, { org, contact: await addressOf(cookie) });

async function tokenFor(cookie, fields = {}) {
  const response = await post("/tokens", cookie, {
    name: "test", days: "90", org: "", scope: fields.org ? ["upload", "yank"] : ["upload", "yank", "claim"], ...fields,
  });
  return (await response.text()).match(/zpkg_[\w-]+/)?.[0];
}

/** As if the person had just shown the GitHub account and the domain that `slug` takes, or only some of them. */
const prove = (where, value, slug, providers = ["github", "dns"]) =>
  db
    .prepare(
      `INSERT INTO account_proofs (user_id, provider, subject, account, expires_at)
       SELECT u.id, p.value, iif(p.value = 'dns', ?2 || '.org', 'for-' || ?2), ?2, unixepoch() + 60
       FROM users u, json_each(?3) p WHERE u.id = (${where})
       ON CONFLICT (user_id, provider, subject) DO UPDATE SET account = excluded.account, expires_at = excluded.expires_at`,
    )
    .bind(value, slug.replaceAll("_", "-"), JSON.stringify(providers))
    .run();
const proveDomain = (login, slug) => prove("SELECT id FROM users WHERE login = ?1", login, slug, ["dns"]);
const proveLogin = (login, slug) => prove("SELECT id FROM users WHERE login = ?1", login, slug);

async function claim(token, slug) {
  const hash = createHash("sha256").update(token).digest("hex");
  await prove("SELECT user_id FROM tokens WHERE token_sha256 = ?1", hash, slug);
  return claimOnly(token, slug);
}

const claimOnly = (token, slug) =>
  call("registry", `${REGISTRY}/v1/orgs`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ slug }),
  });

async function publish(token, org, segment, version = "1.0.0", content = `${org}${segment}${version}`, repo, extra = {}) {
  const bytes = Buffer.from(typeof content === "string" ? archive(content) : content);
  if (repo === undefined) {
    // An ordinary publisher has set up the repository once.
    repo = `https://github.com/${org}/x`;
    const row = await db.prepare("SELECT id FROM orgs WHERE slug = ?").bind(org).first();
    controlFiles.set(`/${org}/x`, `zpkg-verify=${row?.id}`);
  }
  const levels = segment.split(".");
  const form = new FormData();
  form.set(
    "meta",
    JSON.stringify({
      manifest: {
        package: {
          org,
          ...(levels.length === 2 ? { project: levels[0], name: levels[1] } : { name: segment }),
          version,
          description: `about ${segment}`,
          ...(repo !== null && { repository: { vcs: "git", url: repo } }),
        },
      },
      published_at: "2001-01-01T00:00:00Z",
      vcs_tag: `v${version}`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
      format: "tar.gz",
      ...extra,
    }),
  );
  form.set("artifact", new Blob([bytes]), "p.tar.gz");
  const encoded = new Response(form);
  const body = Buffer.from(await encoded.arrayBuffer());
  return call("registry", `${REGISTRY}/v1/packages/${org}/${segment}/versions/${version}`, {
    method: "PUT",
    body,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": encoded.headers.get("content-type"),
      "content-length": String(body.length),
    },
  });
}

const status = async (promise) => {
  const response = await promise;
  return [response.status, (await response.json()).error];
};

test("a person signs in, claims an org, publishes, and anyone can read it", async () => {
  const token = await tokenFor(await signIn(1, "ana"));
  assert.equal((await claim(token, "acme")).status, 201);
  assert.equal((await claim(token, "acme")).status, 200);
  const published = await publish(token, "acme", "net.http_cli");
  assert.equal(published.status, 201);
  assert.equal(published.headers.get("x-zpkg-ghcr"), "not_allowed", "our GitHub token never follows a user's org name");
  const { project, name } = await published.json();
  assert.deepEqual([project, name], ["net", "http_cli"]);

  const version = await (await call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli/versions/1.0.0`)).json();
  assert.deepEqual([version.org, version.project, version.name], ["acme", "net", "http_cli"]);
  const listing = await (await call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli`)).json();
  assert.deepEqual(listing.versions, ["1.0.0"]);
  const found = await (await call("registry", `${REGISTRY}/v1/search?q=http_cli`)).json();
  assert.deepEqual(found.items, [
    { org: "acme", project: "net", name: "http_cli", description: "about net.http_cli", latest: "1.0.0" },
  ]);
  // An org is not the GitHub account of the same name, so nothing is guessed.
  assert.equal((await call("registry", `${REGISTRY}/v1/packages/acme/net.absent`)).status, 404);
  // `_` is a letter here, not a wildcard.
  assert.equal((await (await call("registry", `${REGISTRY}/v1/search?q=http_c_i`)).json()).items.length, 0);

  assert.deepEqual(await status(publish(token, "acme", "net.http_cli", "1.0.0", "other")), [409, "version_already_published"]);
  assert.deepEqual(await status(publish(token, "acme", "net.http-cli")), [409, "name_taken"]);
  const log = await db.prepare("SELECT action FROM audit_log WHERE org = 'acme' ORDER BY seq").all();
  assert.deepEqual(log.results.map((row) => row.action), ["org.claim", "version.publish"]);
});

test("nobody else can publish to, claim or yank in that org", async () => {
  const token = await tokenFor(await signIn(2, "bo"));
  assert.deepEqual(await status(publish(token, "acme", "net.other")), [403, "not_an_org_member"]);
  assert.deepEqual(await status(claim(token, "acme")), [409, "org_taken"]);
  const yank = (bearer) =>
    call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli/versions/1.0.0/yank`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ yanked: true }),
    });
  assert.deepEqual(await status(yank(token)), [403, "not_an_org_member"]);
  assert.deepEqual(await status(yank("zpkg_made-up")), [401, "unauthorized"]);
  assert.deepEqual(await status(yank(OPERATOR)), [403, "org_has_owner"]);
  assert.deepEqual(await status(publish(OPERATOR, "acme", "net.other")), [403, "org_has_owner"]);
  assert.equal((await yank(await tokenFor(await signIn(1, "ana")))).status, 200);
  // Hidden from resolution, still there for a lockfile.
  assert.notEqual((await call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli`)).status, 200);
  const version = await (await call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli/versions/1.0.0`)).json();
  assert.equal(version.yanked, true);
});

test("reserved names, other spellings and orgs with older packages cannot be claimed", async () => {
  assert.equal((await publish(OPERATOR, "legacy-co", "tool")).status, 201);
  const bucket = await mf.getR2Bucket("ARTIFACTS", "registry");
  await bucket.put("metadata/before-accounts/tool/versions/1.0.0.json", "{}");
  const token = await tokenFor(await signIn(3, "cy"));
  assert.equal((await claim(token, "my_co")).status, 201);
  for (const [slug, code, error] of [
    ["com", 409, "org_reserved"],
    ["us", 409, "org_reserved"],
    ["atto_lang", 409, "org_reserved"],
    ["npm", 409, "org_reserved"],
    ["terraform", 409, "org_reserved"],
    ["conda_forge", 409, "org_reserved"],
    ["swift", 409, "org_reserved"],
    ["docker__hub", 409, "org_reserved"],
    ["maven-", 409, "org_reserved"],
    ["zed__pkg", 409, "org_reserved"],
    ["conan-center", 409, "org_reserved"],
    ["before-accounts", 409, "org_has_packages"],
    ["before_accounts", 409, "org_has_packages"],
    ["legacy-co", 409, "org_taken"],
    ["my-co", 409, "org_taken"],
    ["has_a.dot", 422, "invalid_org"],
    ["UPPER", 422, "invalid_org"],
  ]) {
    assert.deepEqual(await status(claim(token, slug)), [code, error], slug);
  }
});

test("the website says why a name cannot be claimed", async () => {
  const cookie = await signIn(3, "cy");
  for (const [org, reason] of [
    ["ores", /This name is reserved.*mailto:alex@atto-lang\.org\?subject=The%20name%20%40ores%20on%20zpkg/s],
    ["before-accounts", /packages from before accounts/],
    ["legacy-co", /legacy-co: this org exists already/],
  ]) {
    const response = await claimHere(cookie, org);
    assert.equal(response.status, 409);
    assert.match(await response.text(), reason);
  }
});

test("the name of a well-known company takes a code, in every spelling", async () => {
  const names = (await db.prepare("SELECT name FROM reserved_orgs").all()).results.map(({ name }) => name);
  assert.ok(names.length > 1000);
  for (const name of ["microsoft", "google", "apple", "cloudflare", "github", "stripe", "redhat"]) assert.ok(names.includes(name), name);

  const token = await tokenFor(await signIn(4601, "co-fan"));
  for (const slug of ["stripe", "red-hat", "red_hat", "micro-soft"]) {
    await proveLogin("co-fan", slug);
    assert.deepEqual(await status(claimOnly(token, slug)), [409, "org_reserved"], slug);
  }
});

/** Signs in the account that OPERATORS names. */
async function operator() {
  await db.batch([
    db.prepare("INSERT INTO users (id, login, created_at, username) VALUES ('code-boss-id', 'code-boss', 1, 'code-boss') ON CONFLICT DO NOTHING"),
    db.prepare("INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES ('github', '4600', 'code-boss-id', 'code-boss', 1) ON CONFLICT DO NOTHING"),
  ]);
  return signIn(4600, "code-boss");
}

test("an operator makes a code, and its owner takes the name with it once", async () => {
  const boss = await operator();
  const owner = await signIn(4602, "real-stripe");
  const other = await signIn(4603, "not-stripe");
  const make = async (org, cookie = boss) => {
    const response = await post("/codes", cookie, { org });
    return { status: response.status, code: (await response.text()).match(/zpkg-org-[0-9a-f]{40}/)?.[0] };
  };
  const enter = async (cookie, code) => {
    const response = await post("/codes/use", cookie, { code });
    return response.status === 303 ? response.headers.get("location") : response.status;
  };
  const row = (slug) => db.prepare("SELECT o.verified_by, u.login FROM orgs o JOIN org_members m ON m.org = o.slug JOIN users u ON u.id = m.user_id WHERE o.slug = ?").bind(slug).all();

  // Only operators, and only soon after signing in.
  assert.match((await view("/orgs?tab=code", boss)).html, /href="\/codes"/);
  assert.doesNotMatch((await view("/orgs?tab=code", owner)).html, /href="\/codes"/);
  assert.equal((await view("/codes", owner)).status, 404);
  assert.equal((await view("/codes", await signIn(4604, "listed-login"))).status, 404, "an account elsewhere makes nobody an operator");
  assert.deepEqual(await make("stripe", owner), { status: 404, code: undefined });
  assert.equal((await post("/codes/cancel", owner, { org: "stripe" })).status, 404);
  assert.equal((await view("/codes")).headers.get("location"), "/");
  await db.prepare("UPDATE sessions SET created_at = created_at - 601 WHERE user_id = (SELECT id FROM users WHERE login = 'code-boss')").run();
  assert.equal((await make("stripe")).status, 403);
  await db.prepare("UPDATE sessions SET created_at = created_at + 601 WHERE user_id = (SELECT id FROM users WHERE login = 'code-boss')").run();
  for (const org of ["terraform", "Has.Dot", ""]) assert.equal((await make(org)).status, 400, org);

  // A newer code replaces the earlier one, and only the hash is kept.
  const replaced = await make("stripe");
  const { code } = await make("@stripe");
  assert.match((await view("/codes", boss)).html, /@stripe/);
  assert.ok(!JSON.stringify((await db.prepare("SELECT * FROM org_codes").all()).results).includes(code.slice(9)));
  for (const wrong of [replaced.code, `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}`, "", "zpkg-org-"]) assert.equal(await enter(owner, wrong), 400);
  await db.prepare("UPDATE org_codes SET expires_at = expires_at - 20 * 86400 - 1 WHERE org = 'stripe'").run();
  assert.equal(await enter(owner, code), 400, "older than 20 days");
  await db.prepare("UPDATE org_codes SET expires_at = expires_at + 20 * 86400 + 1 WHERE org = 'stripe'").run();

  // Two people at once: one gets it.
  const answers = await Promise.all([enter(owner, ` ${code.toUpperCase()} `), enter(other, code)]);
  assert.deepEqual(answers.sort(), ["/orgs/stripe", 400].sort());
  const { results } = await row("stripe");
  assert.equal(results.length, 1);
  assert.equal(results[0].verified_by, "operator");
  const winner = results[0].login === "real-stripe" ? owner : other;
  assert.equal(await enter(winner, code), 400, "used already");
  assert.match((await view("/orgs/stripe", winner)).html, /took the organization with a code/);
  assert.equal((await make("stripe")).status, 400, "it has an owner now");

  // A code never takes a name away, also when somebody got it after the code was made.
  const late = await make("late-co");
  await proveLogin("not-stripe", "late-co");
  assert.equal((await claimOnly(await tokenFor(other), "late-co")).status, 201);
  assert.equal(await enter(owner, late.code), 400);
  assert.deepEqual((await row("late-co")).results.map(({ login }) => login), ["not-stripe"]);

  const cancelled = await make("red_hat");
  assert.equal((await post("/codes/cancel", boss, { org: "red_hat" })).headers.get("location"), "/codes");
  assert.equal(await enter(owner, cancelled.code), 400);
  const spelled = await make("red_hat");
  assert.equal(await enter(owner, spelled.code), "/orgs/red_hat");

  const off = await make("adobe");
  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'real-stripe'").run();
  await enter(owner, off.code);
  assert.deepEqual((await row("adobe")).results, []);
});

test("an operator gives a reserved name to a person who has signed in", async () => {
  await signIn(77, "gail");
  await signIn(78, "hugo");
  const run = async (statements) =>
    (await db.batch(statements.map(({ sql, params }) => db.prepare(sql).bind(...params)))).map(({ results }) => results);
  const why = async (org, githubId) => refusal(org, ...(await run(questions(org, githubId))));
  const give = (org, githubId) => run(gift({ org, githubId, actor: "op", id: `id-${org}-${githubId}`, now: 5 }));
  const owners = async (org) =>
    (await db.prepare("SELECT u.login FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org = ?").bind(org).all())
      .results.map(({ login }) => login);

  assert.match(await why("ores", "7777"), /never signed in/);
  await give("ores", "7777");
  assert.equal(await db.prepare("SELECT 1 FROM orgs WHERE slug = 'ores'").first(), null);

  assert.equal(await why("ores", "77"), null);
  await give("ores", "77");
  assert.deepEqual(await owners("ores"), ["gail"]);
  const entries = async () => (await db.prepare("SELECT actor, action FROM audit_log WHERE org = 'ores'").all()).results;
  assert.deepEqual(await entries(), [{ actor: "operator:op", action: "org.give" }]);
  const page = await view("/orgs/ores", await signIn(77, "gail"));
  assert.match(page.html, /Ownership: given by the registry operator/);

  // A second gift changes nothing, for the same person or another one.
  assert.match(await why("ores", "78"), /already has members/);
  await give("ores", "77");
  await give("ores", "78");
  assert.deepEqual(await owners("ores"), ["gail"]);
  assert.equal((await entries()).length, 1);

  // An org that exists without an owner, and one in another spelling.
  assert.equal((await publish(OPERATOR, "older-co", "tool")).status, 201);
  assert.equal(await why("older-co", "78"), null);
  await give("older-co", "78");
  assert.deepEqual(await owners("older-co"), ["hugo"]);
  assert.match(await why("older_co", "78"), /differs only in/);
  await give("older_co", "78");
  assert.deepEqual(await owners("older_co"), []);

  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'hugo'").run();
  assert.match(await why("official", "78"), /switched off/);
  await give("official", "78");
  assert.equal(await db.prepare("SELECT 1 FROM orgs WHERE slug = 'official'").first(), null);

  // The script cannot know which of several accounts is meant.
  await signIn(79, "ines");
  await db.batch([
    db.prepare("INSERT INTO users (id, login, created_at) VALUES ('ines-2', 'ines', 1)"),
    db.prepare("INSERT INTO identities (provider, subject, user_id, login) VALUES ('github', '79', 'ines-2', 'ines')"),
  ]);
  assert.match(await why("official", "79"), /several accounts/);
  await give("official", "79");
  assert.equal(await db.prepare("SELECT 1 FROM orgs WHERE slug = 'official'").first(), null);

  const asked = { org: "zed-pkg", login: "gail", githubId: "77" };
  assert.equal(mistakeIn(asked), null);
  for (const wrong of [{ org: "a.b" }, { org: "npm" }, { login: "a/b" }, { githubId: "7x" }, { githubId: "" }]) {
    assert.notEqual(mistakeIn({ ...asked, ...wrong }), null, JSON.stringify(wrong));
  }
});

test("an org with another registry's name can neither publish nor be listed", async () => {
  const token = await tokenFor(await signIn(40, "early"));
  assert.equal((await claim(token, "early-org")).status, 201);
  const { user_id } = await db.prepare("SELECT user_id FROM org_members WHERE org = 'early-org'").first();
  await db.batch([
    db.prepare("INSERT INTO orgs (slug, collision_key, created_by, created_at, id) VALUES ('terraform', 'terraform', ?, 1, 'early')").bind(user_id),
    db.prepare("INSERT INTO org_members (org, user_id, role) VALUES ('terraform', ?, 'owner')").bind(user_id),
  ]);
  const search = async () => (await call("registry", `${REGISTRY}/v1/search?q=lookalike`)).json();
  const changes = async () => (await (await call("registry", `${REGISTRY}/v1/changes`)).json()).items.map(({ org }) => org);

  assert.deepEqual(await status(publish(token, "terraform", "net.lookalike")), [403, "org_reserved"]);
  assert.deepEqual(await status(publish(OPERATOR, "conda", "lookalike")), [403, "org_reserved"]);

  assert.equal((await publish(token, "early-org", "net.lookalike")).status, 201);
  assert.equal((await search()).items.length, 1);
  await db.batch([
    db.prepare(`INSERT INTO packages (org, name, collision_key, description, created_at, updated_at)
      SELECT 'terraform', name, collision_key, description, created_at, updated_at FROM packages WHERE org = 'early-org'`),
    db.prepare("UPDATE versions SET org = 'terraform' WHERE org = 'early-org'"),
    db.prepare("DELETE FROM packages WHERE org = 'early-org'"),
  ]);
  assert.deepEqual((await search()).items, []);
  assert.ok(!(await changes()).includes("terraform"));
});

test("a name takes an account and a domain, both shown a short time ago", async () => {
  const row = (slug) => db.prepare("SELECT slug, verified_by FROM orgs WHERE slug = ?").bind(slug).first();
  const unproven = async (token, slug, why) => assert.deepEqual(await status(claimOnly(token, slug)), [403, "org_unproven"], why ?? slug);
  const cookie = await signIn(500, "Pat-Doe");
  const token = await tokenFor(cookie);
  await unproven(token, "pat-doe", "the account alone");
  assert.match((await view("/orgs", cookie)).html, /github\.com\/pat-doe<\/td><td>needs a domain/);

  await proveDomain("Pat-Doe", "pat-doe");
  await proveDomain("Pat-Doe", "only-domain");
  for (const slug of ["somebody", "pat", "pat-doe-co", "patdoe", "only-domain"]) await unproven(token, slug);
  const { html } = await view("/orgs", cookie);
  assert.match(html, /Claim @pat-doe<\/button>/);
  assert.match(html, /only-domain\.org<\/td><td>needs an account/);
  const refused = await claimHere(cookie, "somebody");
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /a name takes two proofs/);

  for (const provider of ["github", "dns"]) {
    await db.prepare("UPDATE account_proofs SET expires_at = unixepoch() WHERE provider = ? AND account = 'pat-doe'").bind(provider).run();
    await unproven(token, "pat-doe", `${provider} is too old`);
    await prove("SELECT id FROM users WHERE login = ?1", "Pat-Doe", "pat-doe");
  }

  // Another person's proofs are no help, also not one of each.
  const other = await tokenFor(await signIn(501, "quinn"));
  await db.prepare("DELETE FROM account_proofs WHERE account = 'pat-doe' AND provider = 'dns'").run();
  await proveDomain("quinn", "pat-doe");
  await unproven(other, "pat-doe");
  await unproven(token, "pat-doe");

  await signIn(500, "Pat-Doe", { to: "orgs" });
  await db.prepare("DELETE FROM account_proofs WHERE subject = 'for-pat-doe'").run();
  await proveDomain("Pat-Doe", "pat-doe");
  assert.equal((await claimOnly(token, "pat_doe")).status, 201);
  assert.deepEqual(await row("pat_doe"), { slug: "pat_doe", verified_by: "github:500 dns:pat-doe.org" });
  assert.match((await view("/orgs/pat_doe", cookie)).html, /proved with github\.com\/pat-doe \(GitHub id 500\) and the domain pat-doe\.org/);
});

test("the same name on two hosts is enough without a domain", async () => {
  const cookie = await signIn(4560, "two-hosts");
  const token = await tokenFor(cookie);
  const show = (login, slug, ...hosts) => prove("SELECT id FROM users WHERE login = ?1", login, slug, hosts);
  const refused = async (slug, why) => assert.deepEqual(await status(claimOnly(token, slug)), [403, "org_unproven"], why);
  const verifiedBy = async (slug) => (await db.prepare("SELECT verified_by FROM orgs WHERE slug = ?").bind(slug).first()).verified_by;

  // Two domains, or two organizations on one host, are not two hosts.
  await show("two-hosts", "th-one", "gitlab");
  await db
    .prepare(
      `INSERT INTO account_proofs (user_id, provider, subject, account, expires_at)
       SELECT users.id, p.value ->> 0, p.value ->> 1, p.value ->> 2, unixepoch() + 60 FROM users, json_each(?) p WHERE login = 'two-hosts'`,
    )
    .bind(JSON.stringify([["gitlab", "another-id", "th-one"], ["dns", "th-domains.org", "th-domains"], ["dns", "th-domains.com", "th-domains"]]))
    .run();
  await refused("th-one", "one host twice");
  await refused("th-domains", "two domains");

  // Nor are one host each from two people, a host we do not know, or an old proof.
  await signIn(4561, "th-other");
  await show("th-other", "th-split", "github");
  await show("two-hosts", "th-split", "gitlab");
  await refused("th-split", "two people");
  await show("two-hosts", "th-google", "github", "google");
  await refused("th-google", "a sign-in service");
  await show("two-hosts", "th-old", "github", "bitbucket");
  await db.prepare("UPDATE account_proofs SET expires_at = unixepoch() WHERE provider = 'bitbucket' AND account = 'th-old'").run();
  await refused("th-old", "one is too old");

  const { html } = await view("/orgs", cookie);
  assert.match(html, /gitlab\.com\/th-split<\/td><td>needs a domain of this name, or an account on a second host/);
  assert.doesNotMatch(html, /Claim @th-(one|domains|split|old)/);

  await show("two-hosts", "th-co", "gitlab", "github");
  assert.match((await view("/orgs", cookie)).html, /Claim @th-co<\/button>/);
  assert.equal((await claimOnly(token, "th-co")).status, 201);
  assert.equal(await verifiedBy("th-co"), "github:for-th-co gitlab:for-th-co");
  assert.match((await view("/orgs/th-co", cookie)).html, /proved with github\.com\/th-co \(GitHub id for-th-co\) and gitlab\.com\/th-co \(GitLab id/);

  await show("two-hosts", "th-rest", "gitlab", "bitbucket");
  assert.equal((await claimOnly(token, "th-rest")).status, 201);
  assert.equal(await verifiedBy("th-rest"), "bitbucket:for-th-rest gitlab:for-th-rest");

  await show("two-hosts", "th-all", "gitlab", "github", "dns");
  assert.equal((await claimOnly(token, "th-all")).status, 201);
  assert.equal(await verifiedBy("th-all"), "github:for-th-all dns:th-all.org", "a domain says more than a second host");
});

test("a domain is proved by a TXT record that is made for this person", async () => {
  const cookie = await signIn(540, "dora");
  const page = async (domain) => view(`/domains?domain=${encodeURIComponent(domain)}`, cookie);
  for (const domain of ["foo.github.io", "foo", "localhost", "co.uk.evil", "a.b.c.org", "foo_bar.org", "foo.nosuchending", "", "x-.org", "foo.org/path"]) {
    assert.equal((await page(domain)).status, 400, domain);
  }
  const { html } = await page(" HTTPS://www.Dora-Co.org/ ");
  const value = html.match(/zpkg-verify=[0-9a-f]{40}/)[0];
  assert.match(html, /_zpkg\.dora-co\.org/);
  const other = await view("/domains?domain=dora-co.org", await signIn(541, "else"));
  assert.ok(!other.html.includes(value), "another person gets another value");

  const check = (domain = "dora-co.org") => post("/domains", cookie, { domain });
  const host = "_zpkg.dora-co.org";
  const record = (data, more = {}) => ({ name: host, type: 16, data, ...more });
  const has = async () => (await db.prepare("SELECT count(*) AS n FROM account_proofs WHERE subject = 'dora-co.org' AND provider = 'dns'").first()).n === 1;
  for (const [records, why] of [
    [undefined, /not there yet/],
    ["down", /did not answer/],
    [[record('"zpkg-verify=another"')], /not there yet/],
    [[record(`"x${value}"`)], /not there yet/],
    [[record(`"${value}"`, { name: "elsewhere.test" })], /not there yet/],
    [[record(`"${value}"`, { type: 5 })], /not there yet/],
  ]) {
    txt.set(host, records);
    assert.match(await (await check()).text(), why);
    assert.equal(await has(), false);
  }
  txt.set(host, [record('"v=spf1"'), record(`"${value.slice(0, 20)}" "${value.slice(20)}"`, { name: `${host}.` })]);
  assert.equal((await check()).headers.get("location"), "/orgs");
  assert.equal(await has(), true);
  assert.equal((await check("dora-co.com")).status, 200, "another ending is another domain");
  assert.match((await view("/domains?domain=dora-co.co.uk", cookie)).html, /_zpkg\.dora-co\.co\.uk/);

  // Two people can hold foo.org and foo.com. Both keep their proof.
  await proveDomain("else", "dora-co");
  const { n } = await db.prepare("SELECT count(*) AS n FROM account_proofs WHERE account = 'dora-co'").first();
  assert.equal(n, 2);
});

test("a domain is proved by a code that is mailed to its administrator", async () => {
  const cookie = await signIn(545, "mia <b>");
  const mails = async () => (await call("mail", "https://mail.test/")).json();
  const send = async (mailbox, domain = "mia-co.org", who = cookie) => (await post("/domains/mail", who, { domain, mailbox })).text();
  const use = async (code, domain = "mia-co.org", who = cookie) => post("/domains/code", who, { domain, code });
  const proofs = async () => (await db.prepare("SELECT subject, account FROM account_proofs WHERE subject LIKE 'mia-%' AND provider = 'dns'").all()).results;

  assert.match((await view("/domains?domain=mia-co.org", cookie)).html, /<option value="admin">admin@mia-co\.org/);
  for (const mailbox of ["mia", "", "admin@evil.test,admin", "Admin"]) assert.match(await send(mailbox), /Choose one of the addresses/);
  assert.equal((await post("/domains/mail", cookie, { domain: "mia.github.io", mailbox: "admin" })).status, 400);
  assert.match(await send("hostmaster"), /could not send a message to hostmaster@mia-co\.org/);
  assert.deepEqual(await mails(), []);

  const html = await send("admin", "https://www.Mia-Co.org/");
  assert.match(html, /We sent a code to admin@mia-co\.org/);
  const [mail, ...more] = await mails();
  assert.equal(more.length, 0);
  assert.deepEqual([mail.to, mail.from.email], ["admin@mia-co.org", "codes@mail.test"]);
  assert.ok(!mail.text.includes("mia <b>"), "a name that somebody chose is not in the message");
  const code = mail.text.match(/zpkg-domain-[0-9a-f]{40}/)[0];
  assert.ok(!html.includes(code));
  assert.ok(!JSON.stringify((await db.prepare("SELECT * FROM domain_codes").all()).results).includes(code.slice(12)));

  const other = await signIn(546, "mallory");
  for (const [text, domain, who] of [["", undefined, cookie], [`${code}0`, undefined, cookie], [code, "mia-co.com", cookie], [code, undefined, other]]) {
    assert.match(await (await use(text, domain, who)).text(), /This code does not work/);
  }
  await db.prepare("UPDATE domain_codes SET expires_at = expires_at - 86400").run();
  assert.match(await (await use(code)).text(), /This code does not work/);
  assert.deepEqual(await proofs(), []);
  await db.prepare("UPDATE domain_codes SET expires_at = expires_at + 86400").run();
  assert.equal((await use(` ${code.toUpperCase()} `)).headers.get("location"), "/orgs");
  assert.deepEqual(await proofs(), [{ subject: "mia-co.org", account: "mia-co" }]);

  // Two went to this domain already, one of which failed. A third is the last, whoever asks.
  assert.match(await send("postmaster", "mia-co.org", other), /We sent a code/);
  assert.match(await send("admin"), /Enough messages were sent today/);
  for (const ending of ["com", "net", "dev"]) assert.match(await send("admin", `mia-co.${ending}`), /We sent a code/);
  assert.match(await send("admin", "mia-co.app"), /Enough messages were sent today/, "five a day for one person");
  assert.equal((await mails()).length, 4);
  await db.prepare("UPDATE domain_codes SET expires_at = unixepoch() - 1").run();
  assert.match(await send("admin"), /We sent a code/);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM domain_codes").first()).n, 1, "old rows are deleted");
  await mails();
});

test("the owner of a domain can claim it without anything else, and publish", async () => {
  const cookie = await signIn(548, "dom");
  const token = await tokenFor(cookie);
  const add = (rows) =>
    db
      .prepare(
        `INSERT INTO account_proofs (user_id, provider, subject, account, expires_at)
         SELECT users.id, p.value ->> 0, p.value ->> 1, p.value ->> 2, unixepoch() + 60 FROM users, json_each(?) p WHERE login = 'dom'`,
      )
      .bind(JSON.stringify(rows))
      .run();
  const refused = async (org, error, code = 403) => assert.deepEqual(await status(claimOnly(token, org)), [code, error], org);

  // On some hosts an account can be called like a domain. That proves nothing about the domain.
  await add([["gitlab", "g1", "com.dom-co"], ["bitbucket", "b1", "com.dom-co"], ["github", "h1", "com.dom-co"]]);
  await refused("com.dom-co", "domain_unproven");
  await proveDomain("dom", "dom-co");
  await refused("org.dom-co", "domain_unproven");
  await db.prepare("DELETE FROM account_proofs WHERE account = 'com.dom-co'").run();

  const show = async (domain) => {
    const { html } = await view(`/domains?domain=${domain}`, cookie);
    txt.set(`_zpkg.${domain}`, [{ name: `_zpkg.${domain}`, type: 16, data: `"${html.match(/zpkg-verify=[0-9a-f]{40}/)[0]}"` }]);
    assert.equal((await post("/domains", cookie, { domain })).headers.get("location"), "/orgs");
  };
  await show("dom-co.com");
  const { html } = await view("/orgs", cookie);
  assert.match(html, /Claim com\.dom-co<\/button>/);
  assert.doesNotMatch(html, /Claim @dom-co/, "one domain is not enough for the short name");
  await refused("dom-co", "org_unproven");
  for (const org of ["com.dom-co.sub", "com.dom-other", "net.dom-co"]) await refused(org, "domain_unproven");
  for (const org of ["com.gitlab.dom", "com.dom_co", "com..dom", "@com.dom-co"]) await refused(org, "invalid_org", 422);

  assert.equal((await claimHere(cookie, "com.dom-co")).headers.get("location"), "/orgs/com.dom-co");
  assert.equal((await db.prepare("SELECT verified_by FROM orgs WHERE slug = 'com.dom-co'").first()).verified_by, "dns:dom-co.com");
  const page = await view("/orgs/com.dom-co", cookie);
  assert.match(page.html, /proved with the domain dom-co\.com/);
  assert.match(page.html, /<h1><svg class="logo".*<\/svg>com\.dom-co<\/h1>/);

  controlFiles.set("/dom/x", `zpkg-verify=${(await db.prepare("SELECT id FROM orgs WHERE slug = 'com.dom-co'").first()).id}`);
  assert.equal((await publish(token, "com.dom-co", "net.http", "1.0.0", undefined, "https://github.com/dom/x")).status, 201);
  const found = await (await call("registry", `${REGISTRY}/v1/packages/com.dom-co/net.http/versions/1.0.0`)).json();
  assert.deepEqual([found.org, found.project, found.name], ["com.dom-co", "net", "http"]);
  assert.equal((await (await call("registry", `${REGISTRY}/v1/packages/com.dom-co/net.http`)).json()).org, "com.dom-co");
  for (const query of ["com.dom-co.net.http", "com.dom-co/net"]) {
    assert.match((await view(`/packages?q=${query}`)).html, /href="\/packages\/com\.dom-co\/net\.http"><code>com\.dom-co\.net\.http</, query);
  }
  assert.match((await view("/packages/com.dom-co/net.http")).html, /<h1><svg class="logo".*<\/svg>com\.dom-co\.net\.http<\/h1>/);

  // A reserved or taken short name says nothing about the domain.
  await show("stripe.dev");
  assert.equal((await claimOnly(token, "dev.stripe")).status, 201);
  // But who had a name before it became a domain ending keeps everything under it.
  await db.prepare("INSERT INTO orgs (slug, collision_key, created_at, id) VALUES ('app', 'app', 1, 'before-the-ending')").run();
  await show("dom-co.app");
  await refused("app.dom-co", "ending_taken", 409);
  await db.prepare("DELETE FROM orgs WHERE id = 'before-the-ending'").run();

  // Another person cannot use this proof, and an old one does not count.
  assert.deepEqual(await status(claimOnly(await tokenFor(await signIn(549, "not-dom")), "app.dom-co")), [403, "domain_unproven"]);
  await db.prepare("UPDATE account_proofs SET expires_at = unixepoch() WHERE provider = 'domain'").run();
  await refused("app.dom-co", "domain_unproven");
});

test("without a sender address no mail is offered or sent", async () => {
  const cookie = await signIn(547, "nomail");
  const page = await call("accounts-as-deployed", `${SITE}/domains?domain=nomail.org`, { headers: { cookie } });
  const html = await page.text();
  assert.match(html, /_zpkg\.nomail\.org/);
  assert.doesNotMatch(html, /domains\/mail/);
});

test("an owner of a GitHub organization can claim its name, and a member cannot", async () => {
  const org = (id, login, role = "admin", state = "active") => ({ state, role, organization: { id, login } });
  const many = Array.from({ length: 100 }, (_, i) => org(7000 + i, `filler-${i}`, "member"));
  memberships = [...many, org(6001, "Big-Co"), org(6002, "just-member", "member"), org(6003, "invited", "admin", "pending"), org("6004", "odd-id")];
  givenBack.length = 0;

  const scope = async (path, cookie = "") =>
    new URL((await call("app", `${SITE}${path}`, { headers: { cookie } })).headers.get("location")).searchParams.get("scope");
  assert.equal(await scope("/login?with=github"), "user:email", "signing in asks for the address only");
  const cookie = await signIn(530, "owner-one");
  assert.deepEqual(givenBack.splice(0), [["token", "gho_x"]]);
  assert.equal(await scope("/show?with=github", cookie), "read:org");
  assert.equal((await show("github", cookie)).location, "/orgs");
  assert.deepEqual(givenBack, [["grant", "gho_x"]], "the permission ends too");
  for (const slug of ["big-co", "just-member", "invited", "odd-id", "owner-one"]) await proveDomain("owner-one", slug);
  const { html } = await view("/orgs", cookie);
  assert.deepEqual([...html.matchAll(/Claim (@[\w-]+)<\/button>/g)].map(([, name]) => name), ["@big-co", "@owner-one"]);

  const token = await tokenFor(cookie);
  for (const slug of ["just-member", "invited", "odd-id"]) {
    assert.deepEqual(await status(claimOnly(token, slug)), [403, "org_unproven"], slug);
  }
  assert.equal((await claimOnly(token, "big_co")).status, 201);
  const row = await db.prepare("SELECT verified_by FROM orgs WHERE slug = 'big_co'").first();
  assert.equal(row.verified_by, "github:6001 dns:big-co.org");
  assert.doesNotMatch((await view("/orgs", cookie)).html, /Claim @big-co/);

  // Someone who is no longer an owner loses the proof the next time we look.
  await proveDomain("owner-one", "short-lived");
  memberships = [org(6005, "short-lived")];
  await show("github", cookie);
  memberships = [];
  await show("github", cookie);
  assert.deepEqual(await status(claimOnly(token, "short-lived")), [403, "org_unproven"]);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM identities WHERE user_id = (SELECT id FROM users WHERE login = 'owner-one')").first()).n, 1);
});

test("a GitLab group and a Bitbucket workspace count as an account too", async () => {
  claims.google = { sub: "g-550", name: "Gia", email: "gia@x.test", email_verified: true };
  const { cookie } = await signInWith("google");
  const token = await tokenFor(cookie);
  const mine = (slug) => proveDomain("Gia (Google)", slug);
  for (const slug of ["gl-group", "gl-sub", "hidden", "bb-space", "bb-member"]) await mine(slug);

  givenBack.length = 0;
  claims.gitlab = { sub: "551", nickname: "gia.x", "https://gitlab.org/claims/groups/owner": ["GL-Group", "gl-group/gl-sub", "hidden"] };
  assert.equal((await show("gitlab", cookie)).location, "/orgs");
  assert.deepEqual(givenBack, [["gitlab", "glpat"]]);
  claims.bitbucket = { values: [
    { administrator: true, workspace: { uuid: "{aa-1}", slug: "bb-space" } },
    { administrator: false, workspace: { uuid: "{aa-2}", slug: "bb-member" } },
  ] };
  assert.equal((await show("bitbucket", cookie)).location, "/orgs");

  for (const slug of ["gl-sub", "hidden", "bb-member"]) assert.deepEqual(await status(claimOnly(token, slug)), [403, "org_unproven"], slug);
  for (const [slug, proof] of [["gl-group", "gitlab:group-908"], ["bb-space", "bitbucket:aa-1"]]) {
    assert.equal((await claimOnly(token, slug)).status, 201, slug);
    assert.equal((await db.prepare("SELECT verified_by FROM orgs WHERE slug = ?").bind(slug).first()).verified_by, `${proof} dns:${slug}.org`);
  }
  // Showing an account gives nobody a way to sign in with it.
  const own = await db.prepare("SELECT provider FROM identities WHERE user_id = (SELECT user_id FROM org_members WHERE org = 'gl-group')").all();
  assert.deepEqual(own.results, [{ provider: "google" }]);
  assert.match((await view("/orgs/gl-group", cookie)).html, /gitlab\.com\/gl-group \(GitLab id 908\)/);

  claims.bitbucket = null;
  const failed = await show("bitbucket", cookie);
  assert.equal(failed.status, 502);
  assert.match(failed.html, /Bitbucket did not show your accounts/);
});

test("the same verified address is one account, whichever service comes first", async () => {
  const userIds = async (...subjects) =>
    (await db.prepare("SELECT DISTINCT user_id FROM identities WHERE subject IN (SELECT value FROM json_each(?))").bind(JSON.stringify(subjects)).all()).results.length;
  claims.google = { sub: "g-560", name: "Mia", email: "Mia@X.test", email_verified: "true" };
  const first = await signInWith("google");
  assert.equal(first.status, 303);
  claims.gitlab = { sub: "561", nickname: "mia", email: "mia@x.test", email_verified: true };
  const second = await signInWith("gitlab");
  await signIn(562, "mia-gh", { email: "mia@x.test" });
  assert.equal(await userIds("g-560", "561", "562"), 1);
  const { html } = await view("/account", second.cookie);
  for (const name of ["Mia \\(Google\\)", "mia \\(GitLab\\)", "mia-gh"]) assert.match(html, new RegExp(name));
  assert.match(html, /Sign out mia</, "the account has its username, whichever service it is");
  assert.match(html, /Primary email: <strong>mia@x\.test<\/strong> <span class="note">Google, GitLab, GitHub</);
  assert.doesNotMatch(html, /Other emails/);
  assert.match(html, /Not used yet[^]*<strong>other-562@x\.test<\/strong> <button>Add</, "GitHub came later and brought another address");
  assert.doesNotMatch(html, /noreply|typed@/);

  // The provider's own id counts from then on, whatever the address becomes.
  claims.google = { ...claims.google, email: "new@x.test" };
  await signInWith("google");
  assert.equal(await userIds("g-560", "561", "562"), 1);
});

test("a sign-in without an account leads to the sign-up, and creates nothing before the person agrees", async () => {
  const users = async () => (await db.prepare("SELECT count(*) AS n FROM users").first()).n;
  const before = await users();
  claims.google = { sub: "g-900", name: "Nia <b>", email: "nia@x.test", email_verified: true };
  const arrive = async (path) => {
    const finished = await visit(await call("app", `${SITE}${path}`));
    return { at: finished.headers.get("location"), signup: cookieFrom(finished, "__Host-zpkg_signup"), session: cookieFrom(finished, "__Host-zpkg_session") };
  };
  const first = await arrive("/login?with=google&to=orgs");
  assert.deepEqual([first.at, first.session], ["/signup", undefined]);
  assert.equal(await users(), before);
  const { html } = await view("/signup", first.signup);
  assert.match(html, /Create your account/);
  assert.match(html, /Google as <strong>Nia &#60;b&#62; \(Google\)/);
  const kept = JSON.stringify((await db.prepare("SELECT * FROM signups").all()).results);
  assert.ok(!kept.includes(first.signup.split("=")[1].split(".")[0]), "the secret is not kept");
  assert.match((await view("/signup?other=yes", first.signup)).html, /Sign up with Google/);

  assert.equal((await post("/signup", first.signup, {}, "https://evil.example")).status, 403);
  assert.equal((await post("/signup", "__Host-zpkg_signup=wrong.")).status, 400);
  assert.equal(await users(), before);
  assert.equal((await agree(first.signup)).headers.get("location"), "/verify");
  assert.equal(await users(), before, "nor before they have an authenticator app");
  const made = await enterCode(first.signup);
  assert.deepEqual([made.status, made.location], [303, "/orgs"], "it goes on to where the sign-in led");
  assert.match((await view("/account", made.cookie)).html, /Nia &#60;b&#62; \(Google\)/);
  assert.equal(await users(), before + 1);
  assert.equal((await post("/signup", first.signup)).status, 400, "only once");

  // From now on they confirm the account, and a sign-up asks whether another one is meant.
  const again = await arrive("/login?with=google");
  assert.deepEqual([again.at, again.session], ["/choose", undefined]);
  const twice = await arrive("/signup?with=google");
  assert.deepEqual([twice.at, twice.session], ["/choose", undefined]);
  assert.equal(await users(), before + 1);
});

test("signing up with a service asks for a username and an authenticator app, and an old sign-up has expired", async () => {
  const page = (await view("/signup")).html;
  for (const name of ["GitHub", "GitLab", "Google", "Atlassian"]) assert.match(page, new RegExp(`Sign up with ${name}`));
  assert.match((await view("/")).html, /Sign in with Google[^]*href="\/signup"/);
  claims.google = { sub: "g-901", name: "Ola", email: "ola@x.test", email_verified: true };
  const arrived = await visit(await call("app", `${SITE}/signup?with=google`));
  assert.equal(arrived.headers.get("location"), "/signup");
  assert.match((await view("/signup", signupCookie(arrived))).html, /name="username" required value="ola"/);
  await agree(signupCookie(arrived));
  const made = await enterCode(signupCookie(arrived));
  assert.equal(made.location, "/");
  assert.match((await view("/account", made.cookie)).html, /Ola \(Google\)/);

  claims.google = { sub: "g-902", name: "Late", email: "late@x.test", email_verified: true };
  const late = cookieFrom(await visit(await call("app", `${SITE}/login?with=google`)), "__Host-zpkg_signup");
  await db.prepare("UPDATE signups SET expires_at = unixepoch() - 1").run();
  assert.match((await view("/signup", late)).html, /Sign up for zpkg/);
  assert.equal((await post("/signup", late)).status, 400);
  assert.equal(await db.prepare("SELECT 1 FROM identities WHERE subject = 'g-902'").first(), null);
});

test("Bitbucket and Hugging Face are ways to sign in too", async () => {
  const userOf = async (subject) => (await db.prepare("SELECT user_id FROM identities WHERE subject = ?").bind(subject).first())?.user_id;
  await signIn(4610, "bea", { email: "bea@x.test" });
  claims.bitbucketUser = { uuid: "{bb-4611}", display_name: "Bea" };
  claims.bitbucketEmails = null;
  assert.equal((await signInWith("bitbucket")).status, 502, "the app lacks the email permission");
  claims.bitbucketEmails = { values: [
    { email: "bea-too@x.test", is_primary: false, is_confirmed: true },
    { email: "bea@x.test", is_primary: true, is_confirmed: true },
  ] };
  assert.equal((await signInWith("bitbucket")).status, 303);
  assert.equal(await userOf("bb-4611"), await userOf("4610"));
  claims.bitbucketUser = { uuid: "{bb-4612}", display_name: "Mallory" };
  claims.bitbucketEmails = { values: [{ email: "bea@x.test", is_primary: true, is_confirmed: false }] };
  assert.match((await signInWith("bitbucket")).html, /Bitbucket did not confirm an email address/);
  assert.equal(await userOf("bb-4612"), undefined, "an unconfirmed address joins nothing");

  givenBack.length = 0;
  claims.huggingface = { sub: "hf-4613", preferred_username: "bea-hf", email: "bea@x.test", email_verified: true };
  const { cookie } = await signInWith("huggingface");
  assert.deepEqual(givenBack, [["huggingface", "hf"]]);
  assert.equal(await userOf("hf-4613"), await userOf("4610"));
  assert.match((await view("/account", cookie)).html, /bea-hf \(Hugging Face\)/);
  assert.doesNotMatch((await view("/orgs?tab=name", cookie)).html, /Show my Hugging Face/, "it proves no org name");
});

test("the browser remembers who signed in last, and shows them above the buttons", async () => {
  const storage = new Map();
  const cookies = new Map();
  /** Runs the page's script as a browser would, on the few elements it uses. */
  const open = ({ html, headers }) => {
    const [, script] = html.match(/<script>(.*?)<\/script>/s);
    const hash = createHash("sha256").update(script).digest("base64");
    assert.ok(headers.get("content-security-policy").includes(`script-src 'sha256-${hash}';`), "the browser would refuse it");
    assert.equal(html.match(/<script/g).length, 1);
    const element = () => ({ textContent: "", hidden: true, listeners: [], addEventListener(_, run) { this.listeners.push(run); } });
    const byId = Object.fromEntries([...html.matchAll(/ id="([\w-]+)"/g)].map(([, id]) => [id, element()]));
    const buttons = [...html.matchAll(/data-with="(\w+)"/g)].map(([, name]) => ({ dataset: { with: name }, classList: new Set() }));
    for (const { classList } of buttons) classList.remove = classList.delete;
    runInNewContext(script, {
      decodeURIComponent,
      addEventListener() {},
      localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
      document: {
        get cookie() { return [...cookies].map((pair) => pair.join("=")).join("; "); },
        set cookie(text) {
          assert.match(text, /^__Host-zpkg-who=; Path=\/; Max-Age=0; Secure/);
          cookies.delete("__Host-zpkg-who");
        },
        getElementById: (id) => byId[id] ?? null,
        querySelectorAll: () => buttons,
      },
    });
    return { byId, used: buttons.filter(({ classList }) => classList.has("used")).map(({ dataset }) => dataset.with) };
  };

  const first = open(await view("/"));
  assert.deepEqual([first.byId["last-sign-in"].hidden, first.used], [true, []], "nobody has signed in yet");

  const evil = '"><img src=x>; ünï';
  profile = { id: 4620, login: evil, email: "lou@x.test" };
  const finished = await visit(await call("app", `${SITE}/login?with=github`));
  const who = finished.headers.getSetCookie().find((one) => one.startsWith("__Host-zpkg-who="));
  assert.match(who, /; Path=\/; Max-Age=300; Secure; SameSite=Lax$/);
  cookies.set("__Host-zpkg-who", who.split(";")[0].split("=").slice(1).join("="));
  assert.equal(finished.headers.get("location"), "/signup", "somebody new");
  const signup = cookieFrom(finished, "__Host-zpkg_signup");
  open(await view("/signup", signup));
  assert.equal(cookies.size, 0, "the cookie goes at once");
  const agreed = await post("/signup", signup, { username: "evil-lou" });
  assert.equal(cookieFrom(agreed, "__Host-zpkg-who"), undefined, "this step has no address, and must not replace the one in the browser");
  assert.ok((await enterCode(signup)).cookie);
  const back = await visit(await call("app", `${SITE}/login?with=github`));
  assert.equal(`${cookieFrom(back, "__Host-zpkg-who")}; Path=/; Max-Age=300; Secure; SameSite=Lax`, who, "an account from before");

  const again = open(await view("/"));
  assert.equal(again.byId["last-sign-in"].hidden, false);
  assert.equal(again.byId["last-name"].textContent, evil);
  assert.equal(again.byId["last-email"].textContent, "lou@x.test");
  assert.deepEqual(again.used, ["github"]);
  again.byId.forget.listeners[0]();
  assert.equal(storage.size, 0);
  assert.equal(open(await view("/")).byId["last-sign-in"].hidden, true);
});

test("the sign-in buttons are a list with a logo each", async () => {
  const { html } = await view("/");
  const names = [...html.matchAll(/<li><a class="button" data-with="\w+" href="\/login\?with=\w+"><svg [^>]+aria-hidden="true"><path d="[^"]+"\/><\/svg>Sign in with ([\w ]+)<\/a><\/li>/g)].map(([, name]) => name);
  assert.deepEqual(names, ["GitHub", "GitLab", "Bitbucket", "Atlassian", "Google", "Hugging Face"]);
  assert.match((await view("/signup")).html, /<li><a class="button" data-with="gitlab" href="\/signup\?with=gitlab"><svg [^>]+><path d="[^"]+"\/><\/svg>Sign up with GitLab<\/a><\/li>/);
});

test("an address that the service has not verified joins no account", async () => {
  await signIn(570, "victim", { email: "victim@x.test" });
  const before = (await db.prepare("SELECT count(*) AS n FROM users").first()).n;
  for (const [provider, answer] of [
    ["atlassian", { account_id: "5f:evil", name: "Evil", email: "victim@x.test" }],
    ["atlassian", { account_id: "5f:evil", name: "Evil", email: "victim@x.test", email_verified: false }],
    ["gitlab", { sub: "571", nickname: "evil", email: "victim@x.test", email_verified: false }],
    ["google", { sub: "g-571", name: "Evil", email: "victim@x.test" }],
  ]) {
    claims[provider] = answer;
    const refused = await signInWith(provider);
    assert.deepEqual([refused.status, refused.cookie], [409, undefined], provider);
    assert.match(refused.html, /You already have an account/);
  }
  assert.equal((await db.prepare("SELECT count(*) AS n FROM users").first()).n, before);

  // GitHub's list can hold an address that is not verified.
  profile = { id: 572, login: "evil-gh", email: "victim@x.test", verified: false };
  const own = await signInWith("github");
  assert.equal(own.status, 303);
  assert.doesNotMatch((await view("/account", own.cookie)).html, /victim/);

});

test("a new account needs a verified address, and an old one without stays", async () => {
  const users = async () => (await db.prepare("SELECT count(*) AS n FROM users").first()).n;
  const before = await users();
  claims.atlassian = { account_id: "5f:new", name: "New\u0000 <i>", email: "new-atl@x.test" };
  claims.gitlab = { sub: "573", nickname: "none" };
  for (const [provider, name] of [["atlassian", "Atlassian"], ["gitlab", "GitLab"]]) {
    for (const way of ["login", "signup"]) {
      const refused = await visit(await call("app", `${SITE}/${way}?with=${provider}`));
      assert.equal(refused.status, 409, `${way} with ${name}`);
      assert.ok(!signupCookie(refused)?.split("=")[1], "nothing to go on with");
      assert.match(await refused.text(), new RegExp(`${name} did not confirm an email address`));
    }
  }
  assert.equal(await users(), before);

  // Somebody who was on the sign-up page already when this rule came.
  const secret = "s".repeat(43);
  await db.prepare("INSERT INTO signups (token_sha256, person, expires_at) VALUES (?, ?, unixepoch() + 600)")
    .bind(createHash("sha256").update(secret).digest("hex"), JSON.stringify({ provider: "atlassian", subject: "5f:new", login: "New", email: null, emailVerified: false })).run();
  assert.equal((await post("/signup", `__Host-zpkg_signup=${secret}.`)).status, 409);
  assert.equal(await users(), before);

  // An account from before opens, and makes no second one.
  await db.batch([
    db.prepare("INSERT INTO users (id, login, created_at) VALUES ('old-atl', 'Old', 1)"),
    db.prepare("INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES ('atlassian', '5f:new', 'old-atl', 'Old', 1)"),
  ]);
  const { signup, html, ids } = await offered("/login?with=atlassian");
  assert.deepEqual(ids, ["old-atl"]);
  assert.match(html, /A new account needs a verified email address, and Atlassian did not confirm one/);
  assert.equal((await post("/choose", signup, { account: "new" })).status, 409);
  const { cookie } = await enter((await offered("/login?with=atlassian")).signup, "old-atl");
  assert.match((await view("/account", cookie)).html, /New &#60;i&#62; \(Atlassian\)/);
  assert.equal(await users(), before + 1);

  // When Atlassian does say so, it is as good as any other.
  claims.atlassian = { account_id: "5f:sure", name: "Sure", email: "sure@x.test", email_verified: true };
  assert.equal((await signInWith("atlassian")).status, 303);
});

test("an account that is switched off stays off with every service", async () => {
  await signIn(575, "banned", { email: "banned@x.test" });
  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'banned'").run();
  claims.google = { sub: "g-575", name: "Banned", email: "banned@x.test", email_verified: true };
  assert.equal((await signInWith("google")).status, 403);
  assert.equal(await db.prepare("SELECT 1 FROM identities WHERE subject = 'g-575'").first(), null);
});

/** Signs in, and returns the accounts on offer with the cookie that knows who it is. */
async function offered(path) {
  const finished = await visit(await call("app", `${SITE}${path}`));
  assert.equal(finished.headers.get("location"), "/choose");
  assert.equal(cookieFrom(finished, "__Host-zpkg_session"), undefined, "nobody is signed in yet");
  const signup = cookieFrom(finished, "__Host-zpkg_signup");
  const { html } = await view("/choose", signup);
  return { signup, html, ids: [...html.matchAll(/name="account" value="([\w-]+)"/g)].map(([, id]) => id) };
}
const userIdOf = async (login) => (await db.prepare("SELECT id FROM users WHERE login = ?").bind(login).first()).id;

test("somebody with several accounts chooses one, and sees which address belongs to each", async () => {
  // GitHub knows two addresses, and each has an account here already.
  claims.google = { sub: "g-580", name: "Home", email: "home@x.test", email_verified: true };
  const home = await signInWith("google");
  const token = await tokenFor(home.cookie);
  await proveDomain("Home (Google)", "home-org");
  claims.bitbucketUser = { uuid: "{bb-580}", display_name: "Home" };
  await db.prepare("INSERT INTO account_proofs VALUES (?, 'github', '5800', 'home-org', unixepoch() + 60)").bind(await userIdOf("Home (Google)")).run();
  assert.equal((await claimOnly(token, "home-org")).status, 201);
  await db.prepare("INSERT INTO packages (org, name, collision_key, created_at, updated_at) VALUES ('home-org', 'net.http', 'net.http', 1, 1)").run();
  claims.gitlab = { sub: "580", nickname: "work", email: "work@y.test", email_verified: true };
  await signInWith("gitlab");

  profile = { id: 580, login: "both", email: "home@x.test", more: ["Work@y.test"] };
  const both = profile;
  const { signup, html, ids } = await offered("/login?with=github&to=account");
  const [homeId, workId] = [await userIdOf("Home (Google)"), await userIdOf("work (GitLab)")];
  assert.deepEqual(ids.toSorted(), [homeId, workId, "new"].toSorted());
  assert.match(html, /GitHub as <strong>both<\/strong>, with these verified email addresses:<\/p><ul><li><strong>home@x\.test<\/strong><\/li><li><strong>work@y\.test<\/strong><\/li><\/ul>/);
  assert.match(html, /<strong>home<\/strong>\s*<ul><li><strong>home@x\.test<\/strong><\/li><\/ul>\s*<form/);
  assert.match(html, /<strong>work<\/strong>\s*<ul><li><strong>work@y\.test<\/strong><\/li><\/ul>\s*<form/);
  assert.doesNotMatch(html, /home-org|net\.http|Organizations|Packages/, "not before the code");
  assert.equal(html.match(/<svg class="avatar"/g).length, 2);

  // Only what was offered, only from our page, and only once.
  await signIn(5801, "stranger");
  assert.equal((await post("/choose", signup, { account: homeId }, "https://evil.example")).status, 403);
  for (const account of [await userIdOf("stranger"), "", "x"]) {
    const refused = await post("/choose", signup, { account });
    assert.deepEqual([refused.headers.get("location"), cookieFrom(refused, "__Host-zpkg_session")], ["/choose", undefined], account);
  }
  const entered = await enter(signup, workId);
  assert.equal(entered.location, "/account", "it goes on to where the sign-in led");
  const mine = (await view("/account", entered.cookie)).html;
  assert.match(mine, /Sign out work</);
  assert.match(mine, /Primary email: <strong>work@y\.test</);
  assert.match(mine, /Not used yet[^]*<strong>home@x\.test<\/strong> <button>Add</, "the address of the other account does not join by this");
  assert.equal((await post("/choose", signup, { account: homeId })).status, 400);
  assert.equal((await view("/choose", signup)).status, 400);

  // The other account is still there the next time, and knows this sign-in only once somebody chose it.
  profile = both;
  assert.equal((await offered("/login?with=github")).ids.length, 3);
  const linked = await db.prepare("SELECT user_id FROM identities WHERE provider = 'github' AND subject = '580'").all();
  assert.deepEqual(linked.results, [{ user_id: workId }]);
});

test("a person creates more accounts with one sign-in, up to a limit", async () => {
  await signIn(590, "many", { email: "many@x.test" });
  const count = async () => (await db.prepare("SELECT count(*) AS n FROM identities WHERE subject = '590'").first()).n;
  const { signup, html } = await offered("/signup?with=github");
  assert.match(html, /You have an account here already/);
  assert.equal((await post("/choose", signup, { account: "new" })).headers.get("location"), "/signup");
  assert.equal((await post("/signup", signup, { username: "many-2" })).headers.get("location"), "/choose", "only on the page that says it is another one");
  assert.match((await view("/signup", signup)).html, /Create another account[^]*value="many-2"/);
  assert.equal((await agree(signup)).headers.get("location"), "/verify");
  const code = await codeFor(signup);
  const made = await Promise.all([1, 2].map(() => post("/verify", signup, { code })));
  assert.equal(made.filter((one) => cookieFrom(one, "__Host-zpkg_session")).length, 1);
  assert.equal(await count(), 2, "two clicks create one account");
  for (let n = 3; n <= 5; n += 1) {
    assert.ok((await enter((await offered("/login?with=github")).signup, "new")).cookie);
    assert.equal(await count(), n);
  }
  const full = await offered("/login?with=github");
  assert.ok(!full.ids.includes("new"));
  assert.match(full.html, /5 accounts here use this GitHub account already/);
  const refused = await post("/choose", full.signup, { account: "new" });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /5 accounts here use this GitHub account already/);
  assert.equal(await count(), 5);
  // A new name there reaches all of them.
  profile = { id: 590, login: "renamed-many", email: "many@x.test" };
  await offered("/login?with=github");
  await post("/choose", full.signup, { account: full.ids[0] });
  const chosen = await offered("/login?with=github");
  await enter(chosen.signup, chosen.ids[0]);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM users WHERE login = 'renamed-many'").first()).n, 5);
});

/** GitHub says who it is and the account is chosen: only the code is missing. */
async function beforeCode(id, login, more = {}) {
  profile = { id, login, ...more };
  const { signup, ids } = await offered("/login?with=github");
  await post("/choose", signup, { account: ids[0] });
  return signup;
}
const enters = async (signup, code) => {
  const entered = await post("/verify", signup, { code });
  return { status: entered.status, location: entered.headers.get("location"), cookie: cookieFrom(entered, "__Host-zpkg_session"), html: await entered.text() };
};
const appOf = async (login) => db.prepare("SELECT * FROM authenticators WHERE user_id = ?").bind(await userIdOf(login)).first();
const wrongFor = (code) => String((Number(code) + 1) % 1e6).padStart(6, "0");

test("a new account needs an authenticator app, which is shown as a picture and as text", async () => {
  profile = { id: 7000, login: "app-user" };
  const signup = signupCookie(await visit(await call("app", `${SITE}/signup?with=github`)));
  await agree(signup);
  const { html } = await view("/verify", signup);
  assert.match(html, /<div class="qr"[^>]*><svg [^>]*viewBox/);
  const key = html.match(/type this key into the app: <code>([A-Z2-7 ]+)</)[1].replaceAll(" ", "");
  assert.ok(html.includes(`otpauth://totp/zpkg:app-user?secret=${key}&#38;issuer=zpkg`));
  assert.equal((await view("/verify", signup)).html, html, "opening it again does not change the key");

  const code = await codeFor(signup);
  const wrong = await enters(signup, wrongFor(code));
  assert.deepEqual([wrong.status, wrong.cookie], [400, undefined]);
  assert.match(wrong.html, /That code is not right/);
  assert.equal(await db.prepare("SELECT 1 FROM users WHERE login = 'app-user'").first(), null, "no account before the code");
  assert.equal((await post("/verify", signup, { code }, "https://evil.example")).status, 403);

  const made = await enters(signup, code);
  assert.ok(made.cookie);
  assert.equal(made.html.match(/<pre>(.*?)<\/pre>/s)[1].match(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/gm).length, 10);
  assert.equal((await enters(signup, code)).status, 400, "only once");
  const stored = JSON.stringify([await appOf("app-user"), (await db.prepare("SELECT * FROM signups").all()).results, (await db.prepare("SELECT * FROM recovery_codes").all()).results]);
  assert.ok(!stored.toUpperCase().includes(key) && !stored.includes(made.html.match(/[a-z2-7]{4}(-[a-z2-7]{4}){3}/)[0].replaceAll("-", "")));
});

test("nothing opens an account without its code, and no code works twice", async () => {
  await signIn(7010, "guarded", { email: "guarded@x.test" });
  // Somebody else controls the address at another service.
  claims.google = { sub: "g-7010", name: "Thief", email: "guarded@x.test", email_verified: true };
  const { signup: thief, html: choice } = await offered("/login?with=google");
  assert.match(choice, /Google as <strong>Thief \(Google\)<\/strong>, with these verified email addresses:<\/p><ul><li><strong>guarded@x\.test<\/strong><\/li><\/ul>/);
  assert.match(choice, /<svg class="avatar"[^]*<strong>guarded<\/strong>/);
  assert.doesNotMatch(choice, /other-7010@|GitHub/, "the other address, and how the owner signs in");
  assert.equal((await view("/verify", thief)).headers.get("location"), "/choose", "no account is chosen yet");
  await post("/choose", thief, { account: await userIdOf("guarded") });
  const asked = (await view("/verify", thief)).html;
  assert.match(asked, /Enter your code[^]*<svg class="avatar"[^]*<strong>guarded</);
  assert.doesNotMatch(asked, /other-7010@|otpauth|class="qr"/, "an app that exists is not shown again");
  const code = await codeFor(thief);
  for (const typed of [wrongFor(code), "", "abc", "aaaa-aaaa-aaaa-aaaa"]) assert.deepEqual([(await enters(thief, typed)).status, (await enters(thief, typed)).cookie], [400, undefined], typed);
  assert.equal((await view("/account", thief)).headers.get("location"), "/");
  assert.equal(await db.prepare("SELECT 1 FROM identities WHERE subject = 'g-7010'").first(), null, "the service is not added without the code");

  const [first, second] = [await beforeCode(7010, "guarded", { email: "guarded@x.test" }), await beforeCode(7010, "guarded", { email: "guarded@x.test" })];
  const right = await codeFor(first);
  const both = await Promise.all([enters(first, right), enters(second, right)]);
  assert.equal(both.filter(({ cookie }) => cookie).length, 1, "the same code at the same time");
  assert.match(both.find(({ cookie }) => !cookie).html, /That code was used already/);
});

test("wrong codes in a row make everybody wait longer each time, and a recovery code still works", async () => {
  await signIn(7020, "guessed");
  const signup = await beforeCode(7020, "guessed");
  const code = await codeFor(signup);
  const tried = await Promise.all(Array.from({ length: 12 }, () => enters(signup, wrongFor(code))));
  assert.equal(tried.filter(({ status }) => status === 400).length, 5, "also when they come at once");
  assert.equal(tried.filter(({ status }) => status === 429).length, 7);
  const locked = await enters(signup, code);
  assert.deepEqual([locked.status, locked.cookie], [429, undefined], "not even the right one");
  assert.match(locked.html, /Try again in \d+ seconds/);
  for (const [tries, seconds] of [[5, 120], [6, 240], [30, 86400], [5000, 86400]]) {
    await db.prepare("UPDATE authenticators SET tries = ?, retry_at = 0 WHERE user_id = ?").bind(tries, await userIdOf("guessed")).run();
    await enters(signup, wrongFor(code));
    const { retry_at: until } = await appOf("guessed");
    assert.ok(Math.abs(until - Date.now() / 1000 - seconds) < 5, `${tries}: ${until}`);
  }
  await db.prepare("INSERT INTO recovery_codes VALUES (?, ?) ON CONFLICT DO NOTHING")
    .bind(await userIdOf("guessed"), createHash("sha256").update("abcdefghijklmnop").digest("hex")).run();
  const saved = await enters(signup, " ABCD-efgh-ijkl-mnop ");
  assert.ok(saved.cookie);
  assert.equal(saved.location, "/account#authenticator");
  assert.match((await view("/account", saved.cookie)).html, /You have 10 of 10 recovery codes left/);
  assert.equal((await enters(await beforeCode(7020, "guessed"), "abcd-efgh-ijkl-mnop")).status, 400, "only once");

  await db.prepare("UPDATE authenticators SET retry_at = 0 WHERE user_id = ?").bind(await userIdOf("guessed")).run();
  assert.ok(await signIn(7020, "guessed"));
  const { tries, retry_at: wait } = await appOf("guessed");
  assert.deepEqual([tries, wait], [0, 0], "the right code starts over");
});

/** A Google account opens an account here, and then GitHub names the same address for the first time. */
async function firstTime(id, { more = [], gmail = `inbox-${id}@x.test` } = {}) {
  await db.prepare("DELETE FROM email_codes").run();
  claims.google = { sub: `g-${id}`, name: `Inbox ${id}`, email: gmail, email_verified: true };
  const { cookie } = await signInWith("google");
  const account = await userIdOf(`Inbox ${id} (Google)`);
  await mails();
  const again = async () => {
    profile = { id, login: `inbox-${id}`, email: gmail, more };
    const { signup } = await offered("/login?with=github");
    assert.equal((await post("/choose", signup, { account })).headers.get("location"), "/verify");
    return signup;
  };
  const linked = async () => (await db.prepare("SELECT 1 FROM identities WHERE provider = 'github' AND subject = ?").bind(String(id)).first()) !== null;
  return { cookie, account, again, linked, email: gmail };
}
const inbox = async (signup, code) => {
  const answer = await post("/verify/email", signup, { code });
  return { status: answer.status, location: answer.headers.get("location"), cookie: cookieFrom(answer, "__Host-zpkg_session"), html: await answer.text() };
};
const codeIn = ({ text }) => text.match(/^\d{6}$/m)[0];

test("a service that opens an account for the first time takes a code from its inbox, once", async () => {
  const { again, linked, email } = await firstTime(17600);
  const signup = await again();
  // Nothing is mailed before the code from the app.
  assert.equal((await view("/verify/email", signup)).headers.get("location"), "/verify");
  assert.equal((await post("/verify/email/send", signup)).headers.get("location"), "/verify");
  assert.equal((await inbox(signup, "000000")).location, "/verify");
  const right = await codeFor(signup);
  assert.equal((await enters(signup, wrongFor(right))).status, 400);
  assert.deepEqual(await mails(), []);

  const entered = await enters(signup, await codeFor(signup));
  assert.deepEqual([entered.status, entered.location, entered.cookie], [303, "/verify/email", undefined]);
  const [message, ...others] = await mails();
  assert.deepEqual([message.to, others.length], [email, 0]);
  assert.match(message.text, /open your account at https:\/\/app\.zpkg\.net with a GitHub account/);
  for (let n = 0; n < 2; n += 1) assert.match((await view("/verify/email", signup)).html, /inbox-17600@x\.test/);
  assert.equal((await view("/verify", signup)).headers.get("location"), "/verify/email");
  assert.deepEqual(await mails(), [], "opening a page sends nothing");
  assert.equal(await linked(), false);

  const wrong = await inbox(signup, wrongFor(codeIn(message)));
  assert.deepEqual([wrong.status, wrong.cookie], [400, undefined]);
  assert.equal((await post("/verify/email", signup, { code: codeIn(message) }, "https://evil.example")).status, 403);
  assert.equal(await linked(), false);
  const both = await Promise.all([inbox(signup, codeIn(message)), inbox(signup, codeIn(message))]);
  assert.equal(both.filter(({ cookie }) => cookie).length, 1, "it works once");
  assert.equal(await linked(), true);

  // From then on the app is enough.
  const next = await enters(...(await again().then(async (one) => [one, await codeFor(one)])));
  assert.deepEqual([next.location, Boolean(next.cookie)], ["/", true]);
  assert.deepEqual(await mails(), []);
});

test("the inbox is that of the primary address, and its code is for one service and one account", async () => {
  const { again, linked, cookie, account } = await firstTime(17601, { more: [] });
  // The account gets another address and makes it the primary one.
  claims.gitlab = { sub: "17601", nickname: "main-17601", email: "main-17601@x.test", email_verified: true };
  await db.batch([
    db.prepare("INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES ('gitlab', '17601', ?, 'main-17601 (GitLab)', 1)").bind(account),
    db.prepare("INSERT INTO identity_emails (provider, subject, email, is_main) VALUES ('gitlab', '17601', 'main-17601@x.test', 1)"),
    db.prepare("UPDATE users SET primary_email = 'main-17601@x.test' WHERE id = ?").bind(account),
  ]);
  assert.match((await view("/account", cookie)).html, /Primary email: <strong>main-17601@x\.test/);
  const signup = await again();
  await enters(signup, await codeFor(signup));
  const [message] = await mails();
  assert.equal(message.to, "main-17601@x.test", "not the address that led here");

  // A code for a change of addresses does not do, nor one for another service.
  const other = async (purpose) => {
    const hash = createHash("sha256").update(JSON.stringify(["zpkg-email", account, "main-17601@x.test", purpose, "123456"])).digest("hex");
    await db.prepare("UPDATE email_codes SET tries = 0, code_sha256 = ?").bind(hash).run();
    return inbox(signup, "123456");
  };
  for (const purpose of ["add:main-17601@x.test", "open:gitlab:17601", "open:github:176010"]) assert.equal((await other(purpose)).status, 400, purpose);
  assert.equal(await linked(), false);
  assert.equal((await other("open:github:17601")).status, 303);
  assert.equal(await linked(), true);
});

test("an account without an app takes the inbox first, and does not name an address that was not shown", async () => {
  const { again, linked, account } = await firstTime(17602);
  await db.batch([
    db.prepare("DELETE FROM recovery_codes WHERE user_id = ?").bind(account),
    db.prepare("DELETE FROM authenticators WHERE user_id = ?").bind(account),
    db.prepare("INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES ('gitlab', '17602', ?, 'x (GitLab)', 1)").bind(account),
    db.prepare("INSERT INTO identity_emails (provider, subject, email, is_main) VALUES ('gitlab', '17602', 'secret-17602@x.test', 1)"),
    db.prepare("UPDATE users SET primary_email = 'secret-17602@x.test' WHERE id = ?").bind(account),
  ]);
  const signup = await again();
  // Whoever has only an old address cannot connect their own app.
  assert.equal((await view("/verify", signup)).headers.get("location"), "/verify/email");
  assert.equal((await enters(signup, await codeFor(signup))).location, "/verify/email");
  assert.equal(await db.prepare("SELECT 1 FROM authenticators WHERE user_id = ?").bind(account).first(), null);
  const { html } = await view("/verify/email", signup);
  assert.match(html, /the primary address of this account/);
  assert.match(html, /Send me a code/);
  assert.doesNotMatch(html, /name="code"/);
  assert.deepEqual(await mails(), [], "only the button sends");
  await post("/verify/email/send", signup);
  const [message] = await mails();
  assert.equal(message.to, "secret-17602@x.test");
  assert.doesNotMatch((await view("/verify/email", signup)).html, /secret-17602/);
  const wrong = await inbox(signup, wrongFor(codeIn(message)));
  assert.equal(wrong.status, 400);
  assert.doesNotMatch(wrong.html, /secret-17602/);
  assert.deepEqual([(await inbox(signup, codeIn(message))).location, await linked()], ["/verify", false]);
  assert.match((await view("/verify", signup)).html, /otpauth/);
  assert.ok((await enterCode(signup)).cookie);
  assert.equal(await linked(), true);
});

test("messages for a sign-in are counted apart, and a message that fails opens nothing", async () => {
  const { again, linked, account, cookie } = await firstTime(17603);
  const signup = await again();
  await enters(signup, await codeFor(signup));
  for (let n = 0; n < 4; n += 1) assert.equal((await post("/verify/email/send", signup)).status, 303);
  const fifth = (await mails()).at(-1);
  const full = await post("/verify/email/send", signup);
  assert.equal(full.status, 429);
  assert.match(await full.text(), /Enough messages were sent today/);
  assert.equal((await sendTo("new-17603@mail.test", cookie)).status, 200, "the person can still change addresses");
  await mails();
  assert.equal((await inbox(signup, codeIn(fifth))).status, 303, "a code for a change does not replace it");
  assert.equal(await linked(), true);

  // The other way round: all messages for changes are used up.
  const next = await firstTime(17604);
  const row = db.prepare("INSERT INTO email_codes (user_id, email, code_sha256, sent_at) VALUES (?, ?, '', unixepoch())");
  await db.batch(Array.from({ length: 200 }, (_, n) => row.bind(account, `x-${n}@x.test`)));
  assert.equal((await sendTo("more-17603@mail.test", cookie)).status, 429);
  const open = await next.again();
  assert.equal((await enters(open, await codeFor(open))).location, "/verify/email");
  assert.equal((await enterInboxCode(open)).status, 303);
  assert.equal(await next.linked(), true);

  const failing = await firstTime(17605, { gmail: "hostmaster@inbox-17605.test" });
  const stuck = await failing.again();
  const answer = await enters(stuck, await codeFor(stuck));
  assert.deepEqual([answer.status, answer.cookie], [502, undefined]);
  assert.match(answer.html, /could not send the message/);
  assert.equal(await failing.linked(), false);
});

test("a recovery code needs the inbox too, and another app in the meantime asks again", async () => {
  const { again, linked, account } = await firstTime(17606);
  const recovery = "abcd-efgh-ijkl-mnop";
  await db.prepare("INSERT INTO recovery_codes (user_id, code_sha256) VALUES (?, ?)").bind(account, createHash("sha256").update(recovery.replaceAll("-", "")).digest("hex")).run();
  const signup = await again();
  assert.equal((await enters(signup, recovery)).location, "/verify/email");
  const [message] = await mails();
  await db.prepare("UPDATE authenticators SET added_at = added_at + 1 WHERE user_id = ?").bind(account).run();
  assert.equal((await inbox(signup, codeIn(message))).location, "/verify");
  assert.equal(await linked(), false);
  await db.prepare("UPDATE authenticators SET added_at = added_at - 1 WHERE user_id = ?").bind(account).run();
  const opened = await inbox(signup, codeIn(message));
  assert.deepEqual([opened.location, Boolean(opened.cookie)], ["/account#authenticator", true]);
  // Choosing again starts over.
  const second = await firstTime(17607);
  const one = await second.again();
  await enters(one, await codeFor(one));
  await post("/choose", one, { account: second.account });
  assert.equal((await view("/verify/email", one)).headers.get("location"), "/verify");
});

test("an account from before gets its app at the next sign-in, and only one person can add it", async () => {
  const old = await signIn(7030, "veteran");
  await db.batch([
    db.prepare("DELETE FROM recovery_codes WHERE user_id = ?").bind(await userIdOf("veteran")),
    db.prepare("DELETE FROM authenticators WHERE user_id = ?").bind(await userIdOf("veteran")),
    db.prepare("UPDATE sessions SET second_factor = 0 WHERE user_id = ?").bind(await userIdOf("veteran")),
  ]);
  assert.equal((await view("/account", old)).headers.get("location"), "/", "a session without a code has ended");
  const [first, second] = [await beforeCode(7030, "veteran"), await beforeCode(7030, "veteran")];
  assert.match((await view("/verify", first)).html, /Every account now needs an authenticator app/);
  const codes = [await codeFor(first), await codeFor(second)];
  const made = await Promise.all([enters(first, codes[0]), enters(second, codes[1])]);
  assert.equal(made.filter(({ cookie }) => cookie).length, 1);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM recovery_codes WHERE user_id = ?").bind(await userIdOf("veteran")).first()).n, 10);
  const late = await beforeCode(7030, "veteran");
  assert.doesNotMatch((await view("/verify", late)).html, /otpauth/);
});

test("a person connects another app, which ends the old one and every other session", async () => {
  const [other, mine] = [await signIn(7040, "mover"), await signIn(7040, "mover")];
  assert.equal((await view("/account/authenticator", mine)).headers.get("location"), "/account#authenticator");
  const before = await appOf("mover");
  assert.equal((await post("/account/authenticator", mine)).headers.get("location"), "/account/authenticator");
  const { html } = await view("/account/authenticator", mine);
  assert.match(html, /Your present app works until/);
  const started = await appOf("mover");
  assert.equal(started.secret, before.secret);
  const code = await codeAt(await openSecret(TOTP_KEY, started.new_secret), present());
  assert.equal((await post("/account/authenticator/check", mine, { code: wrongFor(code) })).status, 400);
  assert.equal((await appOf("mover")).secret, before.secret);
  const done = await post("/account/authenticator/check", mine, { code });
  assert.match(await done.text(), /Save your recovery codes[^]*earlier ones no longer work/);
  const after = await appOf("mover");
  assert.deepEqual([after.secret, after.new_secret], [started.new_secret, null]);
  assert.equal((await view("/account", other)).headers.get("location"), "/");
  assert.equal((await view("/account", mine)).status, 200);

  const fresh = (await (await post("/account/recovery", mine)).text()).match(/[a-z2-7]{4}(-[a-z2-7]{4}){3}/)[0];
  const signup = await beforeCode(7040, "mover");
  assert.equal((await enters(signup, await codeAt(await openSecret(TOTP_KEY, before.secret), present()))).status, 400, "the old app");
  assert.ok((await enters(signup, fresh)).cookie);
  assert.match((await view("/account", mine)).html, /You have 9 of 10/);

  await db.prepare("UPDATE sessions SET created_at = created_at - 601 WHERE user_id = ?").bind(await userIdOf("mover")).run();
  for (const path of ["/account/authenticator", "/account/authenticator/check", "/account/recovery"]) {
    assert.equal((await post(path, mine, { code })).status, 403, `${path}: a stolen cookie is not enough`);
  }
  assert.equal((await view("/account/authenticator", mine)).status, 403);
  const log = await db.prepare("SELECT action FROM audit_log WHERE actor = ? AND action LIKE 'user.%' ORDER BY seq").bind(await userIdOf("mover")).all();
  assert.deepEqual(log.results.map(({ action }) => action), ["user.create", "user.authenticator.add", "user.authenticator.replace", "user.recovery.new", "user.recovery.use"]);
});

/** Accounts as if somebody had made them with Google, each with its own Google account. */
async function accountsWith(email, count, name) {
  const ids = Array.from({ length: count }, (_, n) => `${name}-${n}`);
  await db.batch(ids.flatMap((id) => [
    db.prepare("INSERT INTO users (id, login, created_at) VALUES (?1, ?1, 1)").bind(id),
    db.prepare("INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES ('google', ?1, ?1, ?1, 1)").bind(id),
    db.prepare("INSERT INTO identity_emails VALUES ('google', ?, ?, 1)").bind(id, email),
  ]));
  return ids;
}
const newAccount = async (path) => enter((await offered(path)).signup, "new");
const noNewAccount = async (path) => post("/choose", (await offered(path)).signup, { account: "new" });
const accountsOf = async (email) =>
  (await db.prepare("SELECT count(DISTINCT user_id) AS n FROM identities JOIN identity_emails USING (provider, subject) WHERE email = ?").bind(email).first()).n;

test("one address has five accounts at most, whichever service it comes from", async () => {
  await accountsWith("full@x.test", 4, "full");
  profile = { id: 5901, login: "full-gh", email: "Full@x.test" };
  claims.gitlab = { sub: "5901", nickname: "full-gl", email: "full@x.test", email_verified: true };
  // Two services at the same time, and there is room for one account. This needs the
  // address in the same transaction as the account.
  const signups = [(await offered("/login?with=github")).signup, (await offered("/login?with=gitlab")).signup];
  for (const signup of signups) assert.equal((await agree(signup)).headers.get("location"), "/verify");
  const made = await Promise.all(signups.map(enterCode));
  assert.deepEqual(made.map(({ status }) => status).toSorted(), [303, 409]);
  assert.equal(await accountsOf("full@x.test"), 5);

  const { html, ids } = await offered("/login?with=github");
  assert.ok(!ids.includes("new"));
  assert.match(html, /5 accounts here use <strong>full@x\.test<\/strong> already/);
  assert.equal((await noNewAccount("/login?with=gitlab")).status, 409);
  assert.equal(await accountsOf("full@x.test"), 5);
});

test("an address known only as a hash counts too", async () => {
  const ids = await accountsWith("hashes@x.test", 5, "hashes");
  await db.batch(ids.flatMap((id) => [
    db.prepare("DELETE FROM identity_emails WHERE subject = ?").bind(id),
    db.prepare("UPDATE identities SET email_sha256 = ? WHERE subject = ?").bind(createHash("sha256").update("hashes@x.test").digest("hex"), id),
  ]));
  profile = { id: 5902, login: "hashes-gh", email: "hashes@x.test" };
  assert.equal((await noNewAccount("/login?with=github")).status, 409);
});

test("each address and each service account is counted by itself", async () => {
  const [x] = await accountsWith("three@x.test", 3, "three-x");
  await accountsWith("three@y.test", 3, "three-y");
  profile = { id: 5903, login: "two-addresses", email: "three@x.test", more: ["three@y.test"] };
  const mine = profile;
  // Six accounts together, but neither address has five, and this GitHub account has none.
  for (let n = 1; n <= 2; n += 1) {
    assert.ok((await newAccount("/login?with=github")).cookie, `account ${n}`);
    profile = mine;
  }
  assert.match((await offered("/login?with=github")).html, /5 accounts here use <strong>three@/);
  // Without the addresses, the GitHub account may still have three more.
  profile = { id: 5903, login: "two-addresses" };
  for (let n = 3; n <= 5; n += 1) {
    assert.ok((await newAccount("/login?with=github")).cookie, `account ${n}`);
  }
  assert.match((await offered("/login?with=github")).html, /5 accounts here use this GitHub account already/);

  // It opens those five, and no sixth one by its address.
  profile = mine;
  const { signup, ids } = await offered("/login?with=github");
  assert.ok(ids.includes(x));
  const sixth = await post("/choose", signup, { account: x });
  assert.deepEqual([sixth.status, cookieFrom(sixth, "__Host-zpkg_session")], [409, undefined]);
  const own = ids.find((id) => !id.startsWith("three-"));
  const fresh = (await offered("/login?with=github")).signup;
  assert.ok((await enter(fresh, own)).cookie);
});

test("who cannot open an account for a limit does not connect an app to it either", async () => {
  const [x] = await accountsWith("limited@x.test", 1, "limited");
  profile = { id: 5904, login: "at-limit", email: "limited@x.test" };
  const { signup } = await offered("/login?with=github");
  assert.equal((await post("/choose", signup, { account: x })).headers.get("location"), "/verify");
  const code = await codeFor(signup);
  // The limit is reached only after the choice.
  await db.batch((await accountsWith("others@x.test", 5, "others")).map((id) =>
    db.prepare("INSERT INTO identities (provider, subject, user_id, login, added_at) VALUES ('github', '5904', ?, 'at-limit', 1)").bind(id)));
  const refused = await enters(signup, code);
  assert.deepEqual([refused.status, refused.cookie], [409, undefined]);
  assert.match(refused.html, /5 accounts here use this GitHub account already/);
  assert.equal(await db.prepare("SELECT 1 FROM authenticators WHERE user_id = ?").bind(x).first(), null, "its owner can still connect one");
  assert.equal(await db.prepare("SELECT 1 FROM identities WHERE user_id = ? AND provider = 'github'").bind(x).first(), null);
});

test("adding a service keeps to both limits", async () => {
  const connectGoogle = async (session, n) => {
    const asked = await post("/account/connect", session, { with: "google" });
    const href = (await asked.text()).match(/href="(https:\/\/accounts\.google\.com[^"]+)"/)[1].replaceAll("&#38;", "&");
    const back = `${SITE}/callback?${new URLSearchParams({ code: CODE, state: new URL(href).searchParams.get("state") })}`;
    const finished = await call("app", back, { headers: { cookie: `${cookieFrom(asked, "__Host-zpkg_login")}; ${session}` } });
    const html = await finished.text();
    if (finished.status === 200) return confirmChange(`sharer-${n}`, session, html);
    return { status: finished.status, location: finished.headers.get("location"), html };
  };
  await db.prepare("DELETE FROM email_codes").run();
  await mails();
  claims.google = { sub: "g-shared", name: "Shared", email: "shared@y.test", email_verified: true };
  const sessions = [];
  for (let n = 0; n < 6; n += 1) sessions.push(await signIn(5910 + n, `sharer-${n}`));
  for (const [n, session] of sessions.slice(0, 5).entries()) assert.equal((await connectGoogle(session, n)).location, "/account#emails");
  const sixth = await connectGoogle(sessions[5]);
  assert.equal(sixth.status, 409);
  assert.match(sixth.html, /5 accounts here use this Google account already/);
  assert.equal((await connectGoogle(sessions[0])).location, "/account", "one that is there already can be added again");

  // Another Google account with the same address is a way around neither.
  claims.google = { sub: "g-shared-2", name: "Shared", email: "shared@y.test", email_verified: true };
  const other = await connectGoogle(sessions[5]);
  assert.equal(other.status, 409);
  assert.match(other.html, /5 accounts here use <strong>shared@y\.test<\/strong> already/);
  assert.equal((await connectGoogle(sessions[1], 1)).location, "/account#emails", "an account that has the address already does not count twice");
  const links = await db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'user.link' AND subject = 'google:g-shared-2'").first();
  assert.equal(links.n, 1, "a refusal is not recorded as a new way to sign in");
});

test("a service whose address the account has already takes the primary inbox too", async () => {
  await db.prepare("DELETE FROM email_codes").run();
  const cookie = await signIn(17610, "same-address", { email: "same-17610@x.test", more: [] });
  claims.google = { sub: "g-17610", name: "Same", email: "same-17610@x.test", email_verified: true };
  await mails();
  const connect = async () => {
    const asked = await post("/account/connect", cookie, { with: "google" });
    const href = (await asked.text()).match(/href="(https:\/\/accounts\.google\.com[^"]+)"/)[1].replaceAll("&#38;", "&");
    const back = `${SITE}/callback?${new URLSearchParams({ code: CODE, state: new URL(href).searchParams.get("state") })}`;
    const finished = await call("app", back, { headers: { cookie: `${cookieFrom(asked, "__Host-zpkg_login")}; ${cookie}` } });
    return { location: finished.headers.get("location"), html: await finished.text() };
  };
  const linked = async () => (await db.prepare("SELECT 1 FROM identities WHERE subject = 'g-17610'").first()) !== null;
  const { html } = await connect();
  const { fields, inboxes } = askedFor(html);
  assert.deepEqual(inboxes, [["same-17610@x.test", "mailed_0"]]);
  assert.equal(await linked(), false, "a session and the service are not enough");
  const noMail = await post("/account/emails/confirm", cookie, { ...fields, mailed_0: "", code: await appCode("same-address") });
  assert.deepEqual([noMail.status, await linked()], [400, false], "nor is the app");
  assert.equal((await confirmChange("same-address", cookie, html)).location, "/account#emails");
  assert.equal(await linked(), true);
  assert.equal((await connect()).location, "/account", "only the first time");
  assert.deepEqual(await mails(), []);
});

/** A sign-up that has reached the page with the username. */
async function arriving(id, login) {
  profile = { id, login };
  return signupCookie(await visit(await call("app", `${SITE}/signup?with=github`)));
}
const usernameOf = async (login) => (await db.prepare("SELECT username FROM users WHERE login = ?").bind(login).first()).username;

test("everybody picks a username at the sign-up, and nobody gets one that others could take for somebody else", async () => {
  await signIn(7100, "Jo-Doe");
  assert.equal(await usernameOf("Jo-Doe"), "jo-doe");
  await db.prepare("INSERT INTO orgs (slug, collision_key, created_at, id) VALUES ('some_shop', 'some-shop', 1, 'org-some-shop')").run();
  const signup = await arriving(7101, "jo-doe");
  assert.match((await view("/signup", signup)).html, /name="username" required value="jo-doe-2"/, "a free one is on offer");
  for (const [typed, why] of [
    ["jo-doe", /Somebody has that username already/], ["JO-DOE", /Somebody has/], ["jod-oe", /Somebody has/], ["jodoe", /Somebody has/],
    ["zpkg", /people could take it for zpkg/], ["ad-min", /people could take it/], ["micro-soft", /people could take it/],
    ["someshop", /There is an organization with that name/],
    ["", /A username has 3 to 30/], ["ab", /A username has/], ["a--b", /A username has/], ["-abc", /A username has/], ["a_bc", /A username has/],
    ["123", /A username has/], ["j\u00f6rg", /A username has/], ["<b>x</b>", /value="&#60;b&#62;x&#60;\/b&#62;"/], ["x".repeat(31), /A username has/],
  ]) {
    const refused = await post("/signup", signup, { username: typed });
    assert.equal(refused.status, 400, typed);
    assert.match(await refused.text(), why, typed);
  }
  assert.equal(await db.prepare("SELECT 1 FROM identities WHERE subject = '7101'").first(), null);
  assert.equal((await post("/signup", signup, { username: " @Jo-Work " })).headers.get("location"), "/verify");
  assert.match((await view("/verify", signup)).html, /otpauth:\/\/totp\/zpkg:jo-work\?/, "the app shows the username");

  // Somebody else is faster with the same one.
  const other = await arriving(7102, "faster");
  await post("/signup", other, { username: "jo-work" });
  assert.ok((await enterCode(other)).cookie);
  const late = await post("/verify", signup, { code: await codeFor(signup) });
  assert.equal(late.headers.get("location"), "/signup?taken=yes");
  assert.match((await view("/signup?taken=yes", signup)).html, /Somebody has that username already/);
  await agree(signup, "jo-work-2");
  assert.ok((await enterCode(signup)).cookie, "the sign-up goes on with another one");

  // At the same moment, only one of them gets it.
  const pair = [await arriving(7103, "twin-a"), await arriving(7104, "twin-b")];
  for (const one of pair) await agree(one, "the-twin");
  const codes = [await codeFor(pair[0]), await codeFor(pair[1])];
  await Promise.all(pair.map((one, n) => post("/verify", one, { code: codes[n] })));
  assert.equal((await db.prepare("SELECT count(*) AS n FROM users WHERE username = 'the-twin'").first()).n, 1);
});

test("an account from before picks a username after its next sign-in, and can change it once in 30 days", async () => {
  await signIn(7110, "from-before");
  const id = await userIdOf("from-before");
  await db.batch([db.prepare("DELETE FROM usernames WHERE user_id = ?").bind(id), db.prepare("UPDATE users SET username = NULL WHERE id = ?").bind(id)]);
  const { signup, ids } = await offered("/login?with=github&to=orgs");
  const { location, cookie } = await enter(signup, ids[0]);
  assert.equal(location, "/account/username?to=orgs");
  const { html } = await view(location, cookie);
  assert.match(html, /Pick a username[^]*value="from-before"[^]*<a href="\/orgs">Not now</);
  assert.match((await view("/orgs", cookie)).html, /Sign out from-before/, "it works without one");

  const pick = async (username) => post("/account/username", cookie, { username, to: "orgs" });
  assert.equal((await pick("zpkg")).status, 400);
  assert.equal((await pick("typo-nmae")).headers.get("location"), "/orgs");
  assert.match((await view("/account", cookie)).html, /Sign out typo-nmae/);
  assert.equal((await pick("typo-name")).status, 303, "the first choice can be put right at once");
  const soon = await pick("third-name");
  assert.equal(soon.status, 400);
  assert.match(await soon.text(), /You can change your username again on \d{4}-/);
  assert.equal(await usernameOf("from-before"), "typo-name");

  // Nobody else gets the old one, and its holder can go back to it.
  const other = await signIn(7111, "imitator");
  assert.match(await (await post("/account/username", other, { username: "typo-nmae" })).text(), /or had it before/);
  await db.prepare("UPDATE users SET username_changed_at = username_changed_at - 30 * 86400 WHERE id = ?").bind(id).run();
  assert.equal((await pick("typo-nmae")).status, 303);
  assert.equal(await usernameOf("from-before"), "typo-nmae");
  const log = await db.prepare("SELECT subject FROM audit_log WHERE actor = ? AND action = 'user.username' ORDER BY seq").bind(id).all();
  assert.deepEqual(log.results.map(({ subject }) => subject), ["typo-nmae", "typo-name", "typo-nmae"]);
  assert.equal((await post("/account/username", cookie, { username: "x-y-z" }, "https://evil.example")).status, 403);
});

test("the publishing limits count all accounts of one person together", async () => {
  await signIn(595, "flooder", { email: "flooder@x.test" });
  const first = await userIdOf("flooder");
  claims.google = { sub: "g-595", name: "Flooder", email: "flooder@x.test", email_verified: true };
  const token = await tokenFor((await enter((await offered("/signup?with=google")).signup, "new")).cookie);
  const second = await userIdOf("Flooder (Google)");
  assert.notEqual(first, second);
  await db.batch([1, 2, 3, 4, 5].map((n) => db.prepare("INSERT INTO uploads (id, user_id, at, size) VALUES (?, ?, unixepoch(), 1)").bind(`flood-${n}`, first)));
  await db.batch([
    db.prepare("INSERT INTO orgs (slug, collision_key, created_by, created_at, id) VALUES ('flood-org', 'flood-org', ?, 1, 'flood')").bind(second),
    db.prepare("INSERT INTO org_members VALUES ('flood-org', ?, 'owner')").bind(second),
  ]);
  const refused = await status(publish(token, "flood-org", "a.b"));
  assert.equal(refused[0], 429, JSON.stringify(refused));
  await db.prepare("DELETE FROM uploads WHERE user_id = ?").bind(first).run();
});

test("an address that is known only as a hash still finds its account, and is shown after the next sign-in", async () => {
  const cookie = await signIn(597, "hashed", { email: "hashed@x.test" });
  await db.batch([
    db.prepare("DELETE FROM identity_emails WHERE subject = '597'"),
    db.prepare("UPDATE identities SET email_sha256 = ? WHERE subject = '597'").bind(createHash("sha256").update("hashed@x.test").digest("hex")),
  ]);
  const unknown = /Primary email: not known[^]*We have no verified email address from GitHub\./;
  assert.match((await view("/account", cookie)).html, unknown);
  // From before hashes were kept.
  await db.prepare("UPDATE identities SET email_sha256 = NULL WHERE subject = '597'").run();
  assert.match((await view("/account", cookie)).html, unknown);
  await db.prepare("UPDATE identities SET email_sha256 = ? WHERE subject = '597'").bind(createHash("sha256").update("hashed@x.test").digest("hex")).run();
  claims.atlassian = { account_id: "5f:597", name: "Evil", email: "hashed@x.test" };
  assert.equal((await signInWith("atlassian")).status, 409);
  claims.google = { sub: "g-597", name: "Hashed", email: "Hashed@x.test", email_verified: true };
  const { cookie: same } = await signInWith("google");
  assert.match((await view("/account", same)).html, /Sign out hashed<[^]*Primary email: <strong>hashed@x\.test/);
  await signIn(597, "hashed", { email: "hashed@x.test" });
  assert.doesNotMatch((await view("/account", cookie)).html, /no verified email address/);
});

test("the choice shows the addresses of old sign-ins too, but none that this person has not shown", async () => {
  const old = (subject, email) =>
    db.batch([
      db.prepare("DELETE FROM identity_emails WHERE subject = ?").bind(subject),
      db.prepare("UPDATE identities SET email_sha256 = ? WHERE subject = ?").bind(email && createHash("sha256").update(email).digest("hex"), subject),
    ]);
  const card = (html, name) => html.match(new RegExp(`<strong>${name}</strong>\\s*<ul>(.*?)</ul>`))[1].split("</li>").slice(0, -1).map((item) => item.replace(/<[^>]+>/g, ""));
  // One account from before any address was kept, and one from when we kept a hash.
  await signIn(601, "oldest", { email: "oldest@x.test", more: [] });
  await old("601", null);
  claims.google = { sub: "g-601", name: "Older", email: "older@y.test", email_verified: true };
  await signInWith("google");
  await old("g-601", "older@y.test");
  // The second one also has a sign-in whose address this person does not show now.
  await db.prepare("INSERT INTO identities (provider, subject, user_id, login, email_sha256, added_at) VALUES ('gitlab', '601', ?, 'older', ?, 9e9)")
    .bind(await userIdOf("Older (Google)"), createHash("sha256").update("secret@z.test").digest("hex")).run();

  profile = { id: 601, login: "oldest", email: "oldest@x.test", more: ["older@y.test"] };
  const { html } = await offered("/login?with=github");
  assert.deepEqual(card(html, "oldest"), ["oldest@x.test", "older@y.test"]);
  assert.deepEqual(card(html, "older"), ["older@y.test"]);
  assert.doesNotMatch(html, /secret@/);
});

test("every account has a picture, and its holder picks another", async () => {
  const cookie = await signIn(598, "pictured");
  const shown = async () => (await view("/account", cookie)).html.match(/<div class="person">(<svg.*?<\/svg>)/)[1].replace(/ (?:width|height)="72"/g, "");
  const automatic = await shown();
  const { html } = await view("/account", cookie);
  assert.equal(html.match(/<button name="avatar"/g).length, 12);
  assert.match(html, /value="0" aria-label="Picture 1" disabled/);
  assert.equal((await post("/account/avatar", cookie, { avatar: "5" })).headers.get("location"), "/account");
  assert.notEqual(await shown(), automatic);
  for (const avatar of ["120", "-1", "x", ""]) assert.equal((await post("/account/avatar", cookie, { avatar })).status, 400, avatar);
  assert.match((await view("/account?pictures=108", cookie)).html, /value="119"[^]*pictures=0#picture/);
  assert.match((await view("/account?pictures=x", cookie)).html, /value="5" aria-label="Picture 6" disabled/);
});

test("the buttons to add and to show a service look like those to sign in", async () => {
  const cookie = await signIn(584, "button-fan");
  const logo = '<svg [^>]+aria-hidden="true"><path d="[^"]+"/></svg>';
  const account = (await view("/account", cookie)).html;
  assert.match(account, new RegExp(`<ul class="buttons providers"><li><form [^>]+>[^]*?<button class="button">${logo}Add GitHub</button></form></li>`));
  assert.match((await view("/orgs?tab=name", cookie)).html, new RegExp(`<ul class="buttons providers"><li><a class="button" href="/show\\?with=github">${logo}Show my GitHub names</a></li>`));
});

test("a person adds a service with another address, from our page and soon after signing in", async () => {
  const cookie = await signIn(585, "adder", { email: "adder@x.test" });
  claims.atlassian = { account_id: "5f:adder", name: "Adder", email: "work@y.test" };
  const connect = async (session) => {
    const asked = await post("/account/connect", session, { with: "atlassian" });
    const html = await asked.text();
    const href = html.match(/href="(https:\/\/auth\.atlassian\.com[^"]+)"/)?.[1].replaceAll("&#38;", "&");
    if (!href) return { status: asked.status, html };
    const back = `${SITE}/callback?${new URLSearchParams({ code: CODE, state: new URL(href).searchParams.get("state") })}`;
    const login = cookieFrom(asked, "__Host-zpkg_login");
    assert.equal((await call("app", back, { headers: { cookie: login } })).status, 400, "only with the session");
    const finished = await call("app", back, { headers: { cookie: `${login}; ${session}` } });
    return { status: finished.status, location: finished.headers.get("location"), html: await finished.text() };
  };
  await db.prepare("DELETE FROM email_codes").run();
  await mails();
  const first = await connect(cookie);
  assert.match(first.html, /Add Atlassian[^]*inbox of adder@x\.test/);
  assert.doesNotMatch((await view("/account", cookie)).html, /Adder \(Atlassian\)/, "not before it is confirmed");
  const added = await confirmChange("adder", cookie, first.html);
  assert.deepEqual([added.location, added.sent], ["/account#emails", ["adder@x.test"]]);
  assert.equal((await connect(cookie)).location, "/account", "it has opened the account, so nothing is asked again");
  assert.match((await view("/account", cookie)).html, /Adder \(Atlassian\)/);
  const through = await signInWith("atlassian");
  assert.match((await view("/account", through.cookie)).html, /Sign out adder/);

  // One sign-in may belong to several accounts, and then it asks which.
  const second = await signIn(586, "other-adder");
  const asking = await connect(second);
  const elsewhere = await post("/account/emails/confirm", cookie, askedFor(asking.html).fields);
  assert.match(await elsewhere.text(), /Start again/, "only the account that asked");
  assert.equal((await confirmChange("other-adder", second, asking.html)).location, "/account#emails");
  assert.match((await view("/account", second)).html, /Adder \(Atlassian\)/);
  assert.equal((await offered("/login?with=atlassian")).ids.length, 2, "both, and no new one");

  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'adder'").run();
  const third = await signIn(587, "third-adder");
  assert.equal((await connect(third)).status, 403, "it belongs to an account that is switched off");
  assert.doesNotMatch((await view("/account", third)).html, /Adder \(/);

  await db.prepare("UPDATE sessions SET created_at = created_at - 601 WHERE user_id = (SELECT id FROM users WHERE login = 'other-adder')").run();
  assert.equal((await connect(second)).status, 403, "a stolen cookie is not enough");
});

const mails = async () => (await call("mail", "https://mail.test/")).json();
/** What the phone of this person shows now. It may be used again at once. */
async function appCode(login) {
  const row = await db.prepare("UPDATE authenticators SET last_step = 0, tries = 0, retry_at = 0 WHERE user_id = (SELECT id FROM users WHERE login = ?) RETURNING secret").bind(login).first();
  return codeAt(await openSecret(TOTP_KEY, row.secret), present());
}
/** The codes in the messages since the last look, as `{ address: code }`. */
const mailedCodes = async () => Object.fromEntries((await mails()).map(({ to, text }) => [to, text.match(/^\d{6}$/m)[0]]));
/** The page that asks for the codes of a change: its hidden fields, and which address each input is for. */
const askedFor = (html) => {
  const form = html.match(/action="\/account\/emails\/confirm">(.*?)<\/form>/s)?.[1] ?? "";
  return {
    fields: Object.fromEntries([...form.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))])),
    inboxes: [...form.matchAll(/inbox of ([^ ]+) <input class="code" name="(\w+)"/g)].map(([, email, name]) => [email, name]),
  };
};
/** Enters all codes that the page asks for. `user` is the login or the id of the account. */
async function confirmChange(user, cookie, html, more = {}) {
  const { fields, inboxes } = askedFor(html);
  const codes = await mailedCodes();
  const { login } = await db.prepare("SELECT login FROM users WHERE login = ?1 OR id = ?1").bind(user).first();
  const answer = await post("/account/emails/confirm", cookie, { ...fields, ...Object.fromEntries(inboxes.map(([email, name]) => [name, codes[email]])), code: await appCode(login), ...more });
  return { status: answer.status, location: answer.headers.get("location"), html: await answer.text(), sent: Object.keys(codes), fields };
}
const sendTo = async (email, cookie, kind = "add") => {
  const answer = await post("/account/emails", cookie, { kind, email });
  return { status: answer.status, html: await answer.text() };
};

test("another address takes codes from its inbox and the primary one, and one from the app", async () => {
  await db.prepare("DELETE FROM email_codes").run();
  await mails();
  const cookie = await signIn(8101, "mailer <b>", { email: "mailer@x.test", more: [] });
  for (const email of ["", "no", "a@b", "a b@x.test", "a@x.test,b@x.test", "a@x.test\nBcc: b@x.test", `${"a".repeat(65)}@x.test`]) {
    assert.equal((await sendTo(email, cookie)).status, 400, email);
  }
  assert.match((await sendTo("Mailer@x.test", cookie)).html, /has this address already/);
  assert.deepEqual(await mails(), []);
  assert.match((await sendTo("hostmaster@x.test", cookie)).html, /could not send a message/);
  await mails();

  const sent = await sendTo(" Second@Mail.test ", cookie);
  const { fields, inboxes } = askedFor(sent.html);
  assert.deepEqual(inboxes, [["mailer@x.test", "mailed_0"], ["second@mail.test", "mailed_1"]]);
  const messages = await mails();
  assert.deepEqual(messages.map(({ to, from }) => [to, from.email]), [["mailer@x.test", "codes@mail.test"], ["second@mail.test", "codes@mail.test"]]);
  assert.match(messages[0].text, /wants to add the address second@mail\.test\./);
  const [old, fresh] = messages.map(({ text }) => text.match(/^\d{6}$/m)[0]);
  assert.ok(messages.every(({ text }) => !text.includes("mailer <b>")), "a name that somebody chose is not in the message");
  assert.ok(!sent.html.includes(old) && !sent.html.includes(fresh));

  const confirm = async (more = {}, who = cookie) => {
    const answer = await post("/account/emails/confirm", who, { ...fields, mailed_0: old, mailed_1: fresh, code: await appCode("mailer <b>"), ...more });
    return [answer.status, answer.status === 303 ? answer.headers.get("location") : (await answer.text()).match(/role="alert">([^<]+)/)?.[1].slice(0, 20)];
  };
  const other = (code) => (code === "000000" ? "000001" : "000000");
  const mailWrong = [400, "A code from your ema"];
  await db.prepare("UPDATE email_codes SET sent_at = sent_at - 600").run();
  assert.deepEqual(await confirm(), mailWrong, "too old");
  await db.prepare("UPDATE email_codes SET sent_at = sent_at + 600, tries = 0").run();
  assert.deepEqual(await confirm({ mailed_0: other(old) }), mailWrong, "the primary inbox");
  assert.deepEqual(await confirm({ mailed_0: "" }), mailWrong);
  assert.deepEqual(await confirm({ mailed_1: other(fresh) }), mailWrong, "the new inbox");
  assert.deepEqual(await confirm({ code: "" }), [400, "Enter the six digits"], "the app");
  await db.prepare("UPDATE email_codes SET tries = 0").run();
  assert.equal((await confirm({ code: other(await appCode("mailer <b>")) }))[0], 400);
  const stranger = await signIn(8102, "stranger", { email: "stranger@x.test" });
  assert.deepEqual(await confirm({}, stranger), mailWrong, "only in the account that asked");
  assert.deepEqual(await confirm({ email: "third@mail.test" }), mailWrong, "only for that address");
  assert.deepEqual(await confirm({ email: "mailer@x.test", kind: "primary" }), [400, undefined]);
  assert.doesNotMatch((await view("/account", cookie)).html, /second@mail\.test/);

  assert.deepEqual(await confirm({ mailed_0: ` ${old.slice(0, 3)} ${old.slice(3)} ` }), [303, "/account#emails"]);
  const { html } = await view("/account", cookie);
  assert.match(html, /Primary email: <strong>mailer@x\.test<\/strong>/);
  assert.match(html, /second@mail\.test<\/strong> <span class="note">added by you/);
  assert.doesNotMatch(html, /<td>email<\/td>/, "it is not a service to sign in with");
  const log = (await db.prepare("SELECT subject FROM audit_log WHERE action = 'user.link' AND subject LIKE 'email:%'").all()).results;
  assert.equal(log.length, 1);
  assert.ok(!log[0].subject.includes("@"), "the log does not keep the address");

  // A service that has verified it finds the account now, and still needs the code from the app.
  claims.google = { sub: "g-8101", name: "Mailer G", email: "second@mail.test", email_verified: true };
  assert.match((await view("/account", (await signInWith("google")).cookie)).html, /Sign out mailer/);
});

/** An account with one address, and what it can do about a lost inbox. */
async function losing(id, { email = `lost-${id}@x.test` } = {}) {
  await db.prepare("DELETE FROM email_codes").run();
  const login = `loser-${id}`;
  const cookie = await signIn(id, login, { email, more: [] });
  const userId = await userIdOf(login);
  await mails();
  const next = `next-${id}@mail.test`;
  const begin = (to = next) => sendTo(to, cookie, "lost");
  /** Enters the code from the new inbox and the one from the app. Returns the answer and the messages that followed. */
  const confirm = async (html, more = {}) => {
    const [message] = (await mails()).slice(-1);
    const { fields, inboxes } = askedFor(html);
    const answer = await post("/account/emails/confirm", cookie, { ...fields, [inboxes[0][1]]: codeIn(message), code: await appCode(login), ...more });
    return { status: answer.status, html: await answer.text(), to: message.to, inboxes: inboxes.map(([one]) => one), after: await mails() };
  };
  const pass = (days) => db.prepare("UPDATE lost_inboxes SET ready_at = ready_at - ? WHERE user_id = ?").bind(days * 86400, userId).run();
  const primary = async () => (await view("/account", cookie)).html.match(/Primary email: <strong>([^<]+)/)[1];
  const waiting = async () => (await db.prepare("SELECT 1 FROM lost_inboxes WHERE user_id = ?").bind(userId).first()) !== null;
  return { cookie, login, userId, email, next, begin, confirm, pass, primary, waiting };
}
const stopKey = ({ text }) => text.match(/\/account\/emails\/stop\?key=([\w-]+)/)[1];

test("somebody who lost the primary inbox gets another one after a week, and the old one is warned", async () => {
  const one = await losing(17700);
  assert.match((await view("/account", one.cookie)).html, /I cannot read the inbox of lost-17700@x\.test any more/);
  assert.equal((await one.begin("lost-17700@x.test")).status, 400, "it is the primary one already");
  const asked = await one.begin();
  assert.equal(asked.status, 200);
  const started = await one.confirm(asked.html);
  assert.deepEqual([started.status, started.inboxes, started.to], [303, [one.next], one.next], "the old inbox is not asked");
  const [warning, ...others] = started.after;
  assert.deepEqual([warning.to, others.length], [one.email, 0]);
  assert.ok(!warning.text.includes(one.next) && !warning.text.includes(one.login), "the old inbox may belong to somebody else");
  const ready = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  assert.ok(warning.text.includes(ready));

  // Nothing has changed, and every page says what waits.
  assert.equal(await one.primary(), one.email);
  assert.doesNotMatch((await view("/account", one.cookie)).html, /next-17700@mail\.test<\/strong> <span/);
  for (const path of ["/", "/orgs", "/account"]) assert.match((await view(path, one.cookie)).html, /cannot read the inbox of <strong>lost-17700@x\.test/);
  const early = await one.begin();
  assert.deepEqual([early.status, early.html.includes(ready)], [409, true]);
  assert.match((await one.begin("other-17700@mail.test")).html, /Another address is waiting/);
  await one.pass(6.9);
  assert.equal((await one.begin()).status, 409);
  assert.deepEqual(await mails(), []);

  await one.pass(0.2);
  assert.match((await view("/", one.cookie)).html, /The wait is over/);
  assert.equal(await one.primary(), one.email, "not by itself");
  const last = await one.begin();
  const wrong = await post("/account/emails/confirm", one.cookie, { ...askedFor(last.html).fields, mailed_0: "", code: await appCode(one.login) });
  assert.equal(wrong.status, 400, "the new inbox is asked again");
  const finished = await one.confirm(last.html);
  assert.deepEqual([finished.status, finished.after], [303, []]);
  assert.deepEqual([await one.primary(), await one.waiting()], [one.next, false]);
  assert.doesNotMatch((await view("/", one.cookie)).html, /cannot read the inbox/);
  // Changes take a code from the new one now.
  assert.deepEqual(askedFor((await sendTo("more-17700@mail.test", one.cookie)).html).inboxes.map(([email]) => email), [one.next, "more-17700@mail.test"]);
  const log = (await db.prepare("SELECT action FROM audit_log WHERE subject = ? ORDER BY seq").bind(one.userId).all()).results.map(({ action }) => action);
  assert.deepEqual(log.filter((action) => /inbox|primary/.test(action)), ["user.inbox.lost", "user.email.primary"]);
});

test("the link in the warning stops the wait without signing in, and opening it does nothing", async () => {
  const one = await losing(17701);
  const key = stopKey((await one.confirm((await one.begin()).html)).after[0]);
  const path = `/account/emails/stop?key=${key}`;
  for (let n = 0; n < 2; n += 1) assert.match((await view(path)).html, /Keep your primary email/);
  assert.equal(await one.waiting(), true);
  for (const bad of ["", "x", key.slice(1)]) assert.equal((await view(`/account/emails/stop?key=${bad}`)).status, 404);
  assert.equal((await post("/account/emails/stop", "", { key }, "https://evil.example")).status, 403);
  assert.equal((await post("/account/emails/stop", "", { key: key.slice(1) })).status, 404);
  assert.equal((await post("/account/emails/stop", "")).headers.get("location"), "/login?to=account");
  assert.equal(await one.waiting(), true);
  const stopped = await post("/account/emails/stop", "", { key });
  assert.equal(stopped.status, 200);
  assert.match(await stopped.text(), /connect another authenticator app/);
  assert.equal(await one.waiting(), false);
  assert.equal((await post("/account/emails/stop", "", { key })).status, 404);
  // Waiting starts from the beginning.
  await one.confirm((await one.begin()).html);
  assert.equal((await one.begin()).status, 409);

  // The button in the account, which is only for the own one.
  const other = await losing(17702);
  await post("/account/emails/stop", other.cookie);
  assert.equal(await one.waiting(), true);
  await post("/account/emails/stop", one.cookie);
  assert.equal(await one.waiting(), false);

  // The page after the link shows what still waits in the account that is signed in, and not what just stopped.
  await other.confirm((await other.begin()).html);
  const stopAs = async (cookie) => (await post("/account/emails/stop", cookie, { key: stopKey((await one.confirm((await one.begin()).html)).after[0]) })).text();
  assert.match(await stopAs(other.cookie), /cannot read the inbox of <strong>lost-17702@x\.test/);
  assert.doesNotMatch(await stopAs(one.cookie), /cannot read the inbox/);
});

test("a wait takes the app, and another app, another primary address or too much time ends it", async () => {
  const one = await losing(17703);
  const asked = await one.begin();
  const noApp = await one.confirm(asked.html, { code: "" });
  assert.deepEqual([noApp.status, noApp.after, await one.waiting()], [400, [], false]);
  const again = async () => assert.equal((await one.confirm((await one.begin()).html)).status, 303);
  await again();
  // A code for the start does not end the wait.
  const start = await losing(17704);
  const html = (await start.begin()).html;
  const code = codeIn((await mails())[0]);
  await start.begin();
  await start.confirm(html);
  await start.pass(7);
  assert.equal((await post("/account/emails/confirm", start.cookie, { ...askedFor(html).fields, mailed_0: code, code: await appCode(start.login) })).status, 400);
  assert.equal(await start.primary(), start.email);

  await db.prepare("UPDATE authenticators SET added_at = added_at + 1 WHERE user_id = ?").bind(one.userId).run();
  await one.pass(8);
  assert.doesNotMatch((await view("/", one.cookie)).html, /cannot read the inbox/, "another app");
  await db.prepare("DELETE FROM email_codes").run();
  await again();
  assert.equal(await one.primary(), one.email, "that was a new start");
  await one.pass(22);
  assert.doesNotMatch((await view("/", one.cookie)).html, /cannot read the inbox/, "too late");
  await again();
  assert.equal(await one.primary(), one.email);

  // Whoever still reads the old inbox can choose another address, and that ends it.
  await db.prepare("DELETE FROM email_codes").run();
  await confirmChange(one.login, one.cookie, (await sendTo("third-17703@mail.test", one.cookie)).html);
  await confirmChange(one.login, one.cookie, (await sendTo("third-17703@mail.test", one.cookie, "primary")).html);
  assert.deepEqual([await one.primary(), await one.waiting()], ["third-17703@mail.test", false]);
  await db.prepare("UPDATE sessions SET created_at = created_at - 601 WHERE user_id = ?").bind(one.userId).run();
  assert.equal((await one.begin()).status, 403, "a stolen cookie is not enough");
});

test("nothing waits without a warning, unless the old address bounces", async () => {
  const broken = await losing(17705, { email: "broken@lost-17705.test" });
  const failed = await broken.confirm((await broken.begin()).html);
  assert.deepEqual([failed.status, await broken.waiting()], [502, false]);
  assert.match(failed.html, /could not warn/);
  const gone = await losing(17706, { email: "hostmaster@lost-17706.test" });
  assert.equal((await gone.confirm((await gone.begin()).html)).status, 303);
  assert.equal(await gone.waiting(), true);
  await gone.pass(7);
  // It was the address of a service, so it is still in the account afterwards.
  assert.equal((await gone.confirm((await gone.begin()).html)).status, 303);
  assert.equal(await gone.primary(), gone.next);
  assert.match((await view("/account", gone.cookie)).html, /hostmaster@lost-17706\.test/);
});

test("a mailed code is tried five times at most, and a new one replaces it", async () => {
  await db.prepare("DELETE FROM email_codes").run();
  await mails();
  const cookie = await signIn(8103, "guesser", { email: "guesser@x.test", more: [] });
  const ask = async (email = "guess@mail.test") => {
    const { status, html } = await sendTo(email, cookie);
    return { status, html, codes: await mailedCodes() };
  };
  const enter = async (codes) =>
    (await post("/account/emails/confirm", cookie, { kind: "add", email: "guess@mail.test", mailed_0: codes["guesser@x.test"], mailed_1: codes["guess@mail.test"], code: await appCode("guesser") })).status;
  const first = (await ask()).codes;
  const wrong = { ...first, "guess@mail.test": first["guess@mail.test"] === "000000" ? "000001" : "000000" };
  assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map(() => enter(wrong))), [400, 400, 400, 400, 400]);
  assert.equal(await enter(first), 400, "the right one comes too late");
  const second = (await ask()).codes;
  if (second["guess@mail.test"] !== first["guess@mail.test"]) assert.equal(await enter(first), 400);
  const third = (await ask()).codes;
  assert.deepEqual((await Promise.all([enter(third), enter(third)])).filter((status) => status === 303).length, 1, "it works once");
  for (const n of [1, 2]) assert.equal((await ask(`guess${n}@mail.test`)).status, 200);
  assert.match((await ask("guess3@mail.test")).html, /Enough messages were sent today/, "five a day to one address");
  await db.prepare("UPDATE email_codes SET sent_at = sent_at - 86400").run();
  assert.equal((await ask("guess3@mail.test")).status, 200);
  await db.prepare("UPDATE sessions SET created_at = created_at - 601 WHERE user_id = (SELECT id FROM users WHERE login = 'guesser')").run();
  assert.equal((await ask("guess4@mail.test")).status, 403, "a stolen cookie is not enough");
});

test("an added address keeps to the limit of accounts, and does not reach a disabled one", async () => {
  const add = async (n, cookie) => {
    await db.prepare("DELETE FROM email_codes").run();
    await mails();
    const asked = await sendTo("shared@mail.test", cookie);
    return asked.status === 200 ? confirmChange(`mail-sharer-${n}`, cookie, asked.html) : asked;
  };
  for (let n = 0; n < 5; n += 1) assert.equal((await add(n, await signIn(8110 + n, `mail-sharer-${n}`))).status, 303);
  const sixth = await signIn(8115, "mail-sharer-5");
  const refused = await add(5, sixth);
  assert.equal(refused.status, 409);
  assert.match(refused.html, /5 accounts here use <strong>shared@mail\.test<\/strong> already/);
  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'mail-sharer-0'").run();
  assert.equal((await add(5, sixth)).status, 403);
  assert.doesNotMatch((await view("/account", sixth)).html, /shared@mail\.test/);
});

test("another primary address takes both inboxes and the app", async () => {
  await db.prepare("DELETE FROM email_codes").run();
  await mails();
  const cookie = await signIn(8120, "chooser", { email: "first@x.test" });
  const primary = async () => (await view("/account", cookie)).html.match(/Primary email: <strong>([^<]+)/)[1];
  assert.equal(await primary(), "first@x.test");
  assert.match((await sendTo("somebody@else.test", cookie, "primary")).html, /one of the addresses of your account/);
  assert.match((await sendTo("first@x.test", cookie, "primary")).html, /primary email already/);

  const recovery = "abcd-efgh-ijkl-mnop";
  await db.prepare("INSERT INTO recovery_codes (user_id, code_sha256) SELECT id, ? FROM users WHERE login = 'chooser'")
    .bind(createHash("sha256").update(recovery.replaceAll("-", "")).digest("hex")).run();
  const left = async () => (await db.prepare("SELECT count(*) AS n FROM recovery_codes WHERE user_id = (SELECT id FROM users WHERE login = 'chooser')").first()).n;
  const before = await left();
  const asked = await sendTo("other-8120@x.test", cookie, "primary");
  assert.deepEqual(askedFor(asked.html).inboxes.map(([email]) => email), ["first@x.test", "other-8120@x.test"]);
  assert.match((await confirmChange("chooser", cookie, asked.html, { code: recovery })).html, /six digits/, "a recovery code does not do");
  assert.equal(await left(), before, "nor is it used up");
  assert.equal(await primary(), "first@x.test");
  const again = await sendTo("other-8120@x.test", cookie, "primary");
  assert.equal((await confirmChange("chooser", cookie, again.html)).status, 303);
  assert.equal(await primary(), "other-8120@x.test");
  assert.equal((await db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'user.email.primary' AND actor = (SELECT id FROM users WHERE login = 'chooser')").first()).n, 1);

  // GitHub no longer has it, so the automatic one counts again.
  profile = { id: 8120, login: "chooser", email: "first@x.test", more: [] };
  await signInWith("github");
  assert.equal(await primary(), "first@x.test");
});

test("an address that a service brings along waits until the primary inbox approves it", async () => {
  await db.prepare("DELETE FROM email_codes").run();
  await mails();
  // A work account, and a GitHub account that has the work address and a private one.
  claims.google = { sub: "g-8130", name: "Worker", email: "worker@acme.test", email_verified: true };
  assert.equal((await signInWith("google")).status, 303);
  const cookie = await signIn(8130, "worker-gh", { email: "worker@home.test", more: ["worker@acme.test"] });
  const page = async () => (await view("/account", cookie)).html;
  assert.match(await page(), /Sign out worker[^]*Primary email: <strong>worker@acme\.test/);
  assert.match(await page(), /Not used yet[^]*worker@home\.test/);
  assert.doesNotMatch((await page()).match(/Other emails:.*?<\/ul>/s)?.[0] ?? "", /home/);

  // Whoever has only the private address does not reach the account.
  claims.gitlab = { sub: "8131", nickname: "home", email: "worker@home.test", email_verified: true };
  assert.equal((await visit(await call("app", `${SITE}/login?with=gitlab`))).headers.get("location"), "/signup");
  assert.match((await sendTo("worker@home.test", cookie, "primary")).html, /one of the addresses/);

  // Signing in again changes nothing about that, and the GitHub account stays a way in.
  await signInWith("github");
  assert.match(await page(), /Not used yet[^]*worker@home\.test/);
  const asked = await sendTo("worker@home.test", cookie);
  const added = await confirmChange("Worker (Google)", cookie, asked.html);
  assert.deepEqual([added.location, added.sent], ["/account#emails", ["worker@acme.test"]], "GitHub has verified the new one");
  assert.doesNotMatch(await page(), /Not used yet/);
  assert.equal((await visit(await call("app", `${SITE}/login?with=gitlab`))).headers.get("location"), "/choose");

  // A new account has all addresses of its first service at once.
  const fresh = await signIn(8132, "two-at-once", { email: "one-8132@x.test", more: ["two-8132@x.test"] });
  assert.doesNotMatch((await view("/account", fresh)).html, /Not used yet/);
});

test("a service with another address needs the primary inbox, and one change does not confirm another", async () => {
  await db.prepare("DELETE FROM email_codes").run();
  await mails();
  const cookie = await signIn(8140, "changer", { email: "changer@x.test", more: [] });
  const add = await sendTo("added-8140@mail.test", cookie);
  const codes = await mailedCodes();
  const primary = { kind: "primary", email: "added-8140@mail.test" };
  const answer = await post("/account/emails/confirm", cookie, { ...primary, mailed_0: codes["changer@x.test"], mailed_1: codes["added-8140@mail.test"], code: await appCode("changer") });
  assert.equal(answer.status, 400);
  await db.prepare("DELETE FROM email_codes").run();
  await sendTo("added-8140@mail.test", cookie);
  assert.equal((await confirmChange("changer", cookie, add.html)).status, 303);
  await db.prepare("DELETE FROM email_codes").run();
  await sendTo("another-8140@mail.test", cookie);
  const others = await mailedCodes();
  const swapped = await sendTo("added-8140@mail.test", cookie, "primary");
  await mails();
  const { fields, inboxes } = askedFor(swapped.html);
  const mixed = Object.fromEntries(inboxes.map(([, name]) => [name, others["changer@x.test"]]));
  assert.equal((await post("/account/emails/confirm", cookie, { ...fields, ...mixed, code: await appCode("changer") })).status, 400, "a code is for one change");
});

/** What a page asks the browser, from the form that its script reads. */
const askedIn = (html) => JSON.parse(html.match(/data-options="([^"]+)"/)[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)));
const answered = async (path, cookie, answer, fields = {}) => {
  const response = await post(path, cookie, { ...fields, answer: JSON.stringify(answer) });
  return { status: response.status, location: response.headers.get("location"), html: await response.text(), cookie: cookieFrom(response, "__Host-zpkg_session") };
};
const startPasskey = async (login, cookie, name = "laptop") =>
  (await post("/account/passkeys", cookie, { name, code: await appCode(login) })).text();
async function addPasskey(login, cookie, one, name = "laptop") {
  const asked = askedIn(await startPasskey(login, cookie, name));
  return answered("/account/passkeys/save", cookie, one.make(asked.challenge), { name });
}
const passkeySignIn = async (one, { to = "", ...more } = {}) =>
  answered("/passkey", "", one.use(askedIn((await view("/passkey")).html).challenge, more), { to });

test("a person adds a passkey with a code from the app, and signs in with it alone", async () => {
  const cookie = await signIn(7901, "keyed");
  const one = device();
  assert.match(await (await post("/account/passkeys", cookie, { name: "laptop", code: "" })).text(), /six digits/);
  assert.match(await (await post("/account/passkeys", cookie, { name: " ", code: await appCode("keyed") })).text(), /Give it a name/);
  const page = await startPasskey("keyed", cookie);
  const asked = askedIn(page);
  assert.deepEqual([asked.rp.id, asked.authenticatorSelection.userVerification, asked.excludeCredentials], ["app.zpkg.net", "required", []]);

  const stranger = await signIn(7902, "not-keyed");
  assert.equal((await answered("/account/passkeys/save", stranger, one.make(asked.challenge), { name: "x" })).status, 400, "only who asked");
  assert.equal((await answered("/account/passkeys/save", cookie, one.make("made-up"), { name: "x" })).status, 400);
  assert.equal((await passkeySignIn(one)).status, 400, "it is not added yet");
  assert.equal((await answered("/account/passkeys/save", cookie, one.make(asked.challenge), { name: "<laptop>" })).location, "/account#passkeys");
  assert.equal((await answered("/account/passkeys/save", cookie, device().make(asked.challenge), { name: "x" })).status, 400, "each challenge works once");
  assert.match((await view("/account", cookie)).html, /&#60;laptop&#62;<\/td><td>[\d-]+<\/td><td>never/);
  assert.deepEqual(askedIn(await startPasskey("keyed", cookie)).excludeCredentials, [one.id]);

  const entered = await passkeySignIn(one, { to: "account" });
  assert.deepEqual([entered.status, entered.location], [303, "/account"]);
  const { html } = await view("/account", entered.cookie);
  assert.match(html, /Sign out keyed/);
  assert.doesNotMatch(html, /<td>never/);
  assert.equal((await passkeySignIn(one, { to: "https://evil.test" })).location, "/");
});

test("a passkey confirms a change of addresses instead of the app", async () => {
  await db.prepare("DELETE FROM email_codes").run();
  await mails();
  const cookie = await signIn(8150, "key-changer", { email: "key-changer@x.test", more: [] });
  const one = device();
  await addPasskey("key-changer", cookie, one);
  const asked = await sendTo("by-key@mail.test", cookie);
  assert.match(asked.html, /Use a passkey instead of the app/);
  const codes = await mailedCodes();
  const fields = { kind: "add", email: "by-key@mail.test", mailed_0: codes["key-changer@x.test"], mailed_1: codes["by-key@mail.test"] };
  const start = async (more) => (await post("/account/emails/confirm", cookie, { ...fields, with: "passkey", ...more })).text();
  assert.match(await start({ mailed_0: "" }), /A code from your email does not work/);
  const { challenge } = askedIn(await start());
  const signIns = askedIn((await view("/passkey")).html).challenge;
  assert.equal((await answered("/account/emails/confirm", cookie, one.use(signIns), fields)).status, 400, "a signature for signing in does not do");
  assert.equal((await answered("/account/emails/confirm", cookie, device().use(challenge), fields)).status, 400, "another passkey");
  await db.prepare("UPDATE email_codes SET tries = 0").run();
  assert.equal((await answered("/account/emails/confirm", cookie, one.use(askedIn(await start()).challenge), fields)).location, "/account#emails");
  assert.match((await view("/account", cookie)).html, /by-key@mail\.test<\/strong> <span class="note">added by you/);
});

test("a passkey alone cannot replace the authenticator app", async () => {
  const cookie = await signIn(7906, "app-keeper");
  const one = device();
  await addPasskey("app-keeper", cookie, one);
  const entered = (await passkeySignIn(one)).cookie;
  for (const path of ["/account/authenticator", "/account/authenticator/check", "/account/recovery"]) {
    const answer = await post(path, entered, { code: "000000" });
    assert.equal(answer.status, 403, path);
    assert.match(await answer.text(), /A passkey is not enough/);
  }
  assert.equal((await view("/account/authenticator", entered)).status, 403);
  assert.equal((await db.prepare("SELECT new_secret FROM authenticators WHERE user_id = (SELECT id FROM users WHERE login = 'app-keeper')").first()).new_secret, null);
  assert.equal((await post("/account/authenticator", cookie)).headers.get("location"), "/account/authenticator", "a sign-in with a code can");
});

test("only a passkey's own fresh signature for this site signs in", async () => {
  const cookie = await signIn(7903, "copied");
  const one = device();
  one.setCounter(5);
  assert.equal((await addPasskey("copied", cookie, one)).status, 303);
  const challenge = askedIn((await view("/passkey")).html).challenge;
  for (const answer of [null, {}, "x", { id: one.id }, device().use(challenge), one.use("made-up")]) {
    assert.equal((await answered("/passkey", "", answer)).status, 400);
  }
  one.setCounter(6);
  const answer = one.use(askedIn((await view("/passkey")).html).challenge);
  assert.equal((await answered("/passkey", "", answer)).status, 303);
  assert.equal((await answered("/passkey", "", answer)).status, 400, "not a second time");
  assert.equal((await passkeySignIn(one)).status, 400, "a counter that stands still is a copy");
  one.setCounter(7);
  assert.equal((await passkeySignIn(one, { flags: 1 })).status, 400, "the device did not check who it is");
  const old = askedIn((await view("/passkey")).html).challenge;
  await db.prepare("UPDATE passkey_challenges SET expires_at = unixepoch()").run();
  assert.equal((await answered("/passkey", "", one.use(old))).status, 400);
  const adding = askedIn(await startPasskey("copied", cookie)).challenge;
  assert.equal((await answered("/passkey", "", one.use(adding))).status, 400, "a challenge is for one purpose");
  assert.equal((await passkeySignIn(one)).status, 303);

  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'copied'").run();
  one.setCounter(8);
  assert.equal((await passkeySignIn(one)).status, 400, "a disabled account stays closed");
});

test("a passkey belongs to one account, which has ten at most and can remove them", async () => {
  const [ann, bob] = [await signIn(7904, "key-ann"), await signIn(7905, "key-bob")];
  const one = device();
  assert.equal((await addPasskey("key-ann", ann, one)).status, 303);
  assert.match((await addPasskey("key-bob", bob, one)).html, /here already/);
  await post("/account/passkeys/remove", bob, { id: one.id });
  assert.equal((await passkeySignIn(one)).status, 303, "nobody removes another's");
  await db.batch(Array.from({ length: 9 }, (_, n) =>
    db.prepare("INSERT INTO passkeys SELECT ?1, user_id, public_key, algorithm, ?1, 0, added_at, NULL FROM passkeys WHERE credential_id = ?2").bind(`more-${n}`, one.id)));
  assert.match(await startPasskey("key-ann", ann), /You have 10 passkeys already/);
  await db.prepare("UPDATE sessions SET created_at = created_at - 601 WHERE user_id = (SELECT id FROM users WHERE login = 'key-ann')").run();
  assert.equal((await post("/account/passkeys/remove", ann, { id: one.id })).status, 403, "a stolen cookie is not enough");
  const again = (await passkeySignIn(one)).cookie;
  assert.equal((await post("/account/passkeys/remove", again, { id: one.id })).status, 303);
  assert.equal((await passkeySignIn(one)).status, 400);
  const log = (await db.prepare("SELECT action FROM audit_log WHERE subject = ? ORDER BY seq").bind(one.id).all()).results;
  assert.deepEqual(log.map(({ action }) => action), ["user.passkey.add", "user.passkey.remove"]);
});

test("the mark turns while the next page loads, and only then", async () => {
  const { html } = await view("/login");
  const script = html.match(/<script>([^]*?)<\/script>/)[1];
  const storage = new Map();
  let now = 1e12;
  /** A page that runs the script, on the few things it uses. */
  const open = () => {
    const [style, listeners] = [{}, {}];
    const mark = { hidden: true, className: "", style: { setProperty: (name, value) => { style[name] = value; } }, removeAttribute() {} };
    const page = { mark, style, listeners, later: null };
    runInNewContext(script, {
      document: { cookie: "", getElementById: (id) => (id === "loading" ? mark : null) },
      location: { href: "https://app.zpkg.net/packages?q=a#top" },
      localStorage: { getItem: () => null },
      sessionStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
      addEventListener: (name, run) => { listeners[name] = run; },
      setTimeout: (run, ms) => { page.later = { run, ms }; },
      clearTimeout() {},
      Date: { now: () => now },
    });
    return page;
  };
  const after = (name, event = {}) => {
    now += 60_000;
    const { mark, listeners } = open();
    assert.ok(mark.hidden);
    listeners[name]({ defaultPrevented: false, ...event });
    return !mark.hidden;
  };
  const click = (href, { download = false, target = "", ...event } = {}) => {
    const { protocol, hash, href: full } = new URL(href, "https://app.zpkg.net/packages?q=a");
    return after("click", { target: { closest: () => ({ protocol, hash, href: full, target, hasAttribute: () => download }) }, ...event });
  };
  const submit = (target, event) => after("submit", { target: { getAttribute: () => target }, ...event });
  for (const href of ["/orgs", "/packages?q=a", "/packages?q=b#top", "https://github.com/x"]) assert.ok(click(href), href);
  for (const href of ["#top", "mailto:x@x.test"]) assert.ok(!click(href), href);
  for (const more of [{ download: true }, { target: "_blank" }, { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { defaultPrevented: true }]) {
    assert.ok(!click("/orgs", more), JSON.stringify(more));
  }
  assert.ok(!after("click", { target: {} }), "no link");
  assert.ok(submit(null) && submit("_self") && !submit("_blank") && !submit(null, { defaultPrevented: true }));
  assert.ok(after("beforeunload"), "a refresh, or a form that a script sends");

  // The next page goes on where this one was, up to the end of the half turn.
  now += 60_000;
  const first = open();
  first.listeners.submit({ target: { getAttribute: () => null } });
  const { ms } = first.later;
  first.listeners.beforeunload();
  assert.equal(first.later.ms, ms, "leaving does not start it again");
  now += 150 + 1000;
  const second = open();
  assert.deepEqual([second.mark.hidden, second.mark.className, second.style], [false, "ends", { "--from": "-1000ms", "--end": "600ms" }]);
  second.later.run();
  assert.ok(second.mark.hidden);
  assert.ok(open().mark.hidden, "only the next page");
  for (const waited of [100, 60_000]) {
    open().listeners.beforeunload();
    now += waited;
    assert.ok(open().mark.hidden, `after ${waited} ms`);
  }
  // Back to a page that the browser kept, and a load that never ends.
  for (const end of [(page) => page.listeners.pageshow({ persisted: true }), (page) => page.later.run()]) {
    const page = open();
    page.listeners.beforeunload();
    assert.ok(!page.mark.hidden);
    end(page);
    assert.ok(page.mark.hidden && storage.size === 0);
  }
});

test("the passkey pages run our two scripts and nothing else", async () => {
  const response = await call("app", `${SITE}/passkey`);
  const html = await response.text();
  const hashes = [...html.matchAll(/<script>([^]*?)<\/script>/g)].map(([, text]) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`);
  assert.equal(hashes.length, 2);
  assert.match(response.headers.get("content-security-policy"), new RegExp(`script-src ${hashes.join(" ").replace(/[+/]/g, "\\$&")};`));
  assert.match((await view("/login")).html, /<li><a class="button" href="\/passkey"><svg [^>]+><path [^>]+><\/svg>Sign in with a passkey<\/a><\/li><\/ul>/);
});

let nextAddress = 0;
/** Each from another network, unless it says which. */
const asks = async (path, body, from = `2001:db8:${(nextAddress += 1).toString(16)}::1`) => {
  const text = JSON.stringify(body);
  const response = await call("app", `${SITE}${path}`, { method: "POST", body: text, headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(text)), "cf-connecting-ip": from } });
  return { status: response.status, ...(await response.json()) };
};
const program = (more = {}) => asks("/cli/start", { name: "zed on <box>", scopes: ["upload"], days: 1, ...more });

test("a program gets a token that its person allows with a passkey", async () => {
  const cookie = await signIn(7201, "cli-ann");
  const one = device();
  await addPasskey("cli-ann", cookie, one);
  const asked = await program();
  assert.equal(asked.status, 200);
  assert.match(asked.user_code, /^[B-Z]{4}-[B-Z]{4}$/);
  assert.equal(asked.verification_uri_complete, `${SITE}/cli?code=${asked.user_code}`);
  const fetchIt = () => asks("/cli/token", { device_code: asked.device_code });
  assert.deepEqual(await fetchIt(), { status: 400, error: "authorization_pending" });
  assert.ok(!JSON.stringify((await db.prepare("SELECT * FROM cli_requests").all()).results).includes(asked.device_code));

  const path = `/cli?code=${asked.user_code.toLowerCase()}`;
  const outside = (await view(path)).html;
  assert.match(outside, /Sign in first/);
  assert.doesNotMatch(outside, /zed on/, "only somebody signed in sees what it asks for");
  const { html } = await view(path, cookie);
  assert.match(html, /zed on &#60;box&#62;/);
  assert.match(html, /<h3>Packages<\/h3><ul><li>Create new packages<\/li><li>Publish new versions<\/li><\/ul>/);
  assert.doesNotMatch(html, /Withdraw and restore/);

  // A signature for signing in, or for another program, allows nothing.
  const signing = askedIn((await view("/passkey")).html).challenge;
  const other = await program();
  const forOther = askedIn((await view(`/cli?code=${other.user_code}`, cookie)).html).challenge;
  for (const challenge of [signing, forOther, "made-up"]) {
    assert.equal((await answered("/cli/allow", cookie, one.use(challenge), { code: asked.user_code })).status, 400);
  }
  assert.equal((await post("/cli/allow", cookie, { request: asked.user_code })).status, 400, "the session alone is not enough");
  assert.equal((await fetchIt()).error, "authorization_pending");
  assert.match((await answered("/cli/allow", cookie, one.use(askedIn(html).challenge), { code: asked.user_code })).html, /gets its token now/);

  const [first, second] = await Promise.all([fetchIt(), fetchIt()]);
  const got = first.token ? first : second;
  assert.match(got.token, /^zpkg_/);
  assert.equal((got === first ? second : first).error, "expired_token", "one token only");
  assert.match((await view("/tokens", cookie)).html, /zed on &#60;box&#62;/);
  const row = await db.prepare("SELECT scopes, org, expires_at - created_at AS seconds FROM tokens WHERE token_sha256 = ?").bind(createHash("sha256").update(got.token).digest("hex")).first();
  assert.deepEqual(row, { scopes: "packages:create packages:publish", org: null, seconds: 86400 });
});

test("a person without a passkey allows a program with the app, or refuses it", async () => {
  const cookie = await signIn(7202, "cli-bob");
  const asked = await program({ scopes: ["yank", "read"], days: 90 });
  const page = (await view(`/cli?code=${asked.user_code}`, cookie)).html;
  assert.doesNotMatch(page, /data-options/);
  const allow = async (code) => (await post("/cli/allow", cookie, { request: asked.user_code, code })).status;
  const code = await appCode("cli-bob");
  assert.equal(await allow(code === "000000" ? "000001" : "000000"), 400);
  assert.equal(await allow(code), 200);
  assert.equal(await allow(code), 404, "it is decided");
  assert.match((await asks("/cli/token", { device_code: asked.device_code })).token, /^zpkg_/);

  const unwanted = await program();
  assert.match(await (await post("/cli/refuse", cookie, { request: unwanted.user_code })).text(), /gets no access/);
  assert.equal((await asks("/cli/token", { device_code: unwanted.device_code })).error, "access_denied");
  assert.equal((await asks("/cli/token", { device_code: unwanted.device_code })).error, "expired_token");

  const late = await program();
  await db.prepare("UPDATE cli_requests SET expires_at = unixepoch()").run();
  assert.equal((await view(`/cli?code=${late.user_code}`, cookie)).status, 404);
  assert.equal((await asks("/cli/token", { device_code: late.device_code })).error, "expired_token");

  const foreign = await program({ org: "site-acme" });
  const answer = await post("/cli/allow", cookie, { request: foreign.user_code, code: await appCode("cli-bob") });
  assert.equal(answer.status, 403, "not in an organization of others");
});

test("one network cannot keep the others from asking", async () => {
  const ask = (from) => asks("/cli/start", { name: "x", scopes: ["upload"], days: 1 }, from);
  for (let n = 1; n <= 10; n += 1) assert.equal((await ask(`2001:db8:ffff:1::${n}`)).status, 200);
  assert.match((await ask("2001:db8:ffff:1:a:b:c:d")).detail, /Try again in some minutes/);
  assert.equal((await ask("2001:db8:ffff:2::1")).status, 200);
  await db.prepare("UPDATE cli_requests SET expires_at = unixepoch()").run();
  assert.equal((await ask("2001:db8:ffff:1::1")).status, 200);
  const answers = [];
  for (let n = 0; n < 62; n += 1) answers.push((await asks("/cli/token", { device_code: "x" }, "192.0.2.77")).error);
  assert.deepEqual([answers[0], answers.at(-1)], ["expired_token", "slow_down"]);
});

test("requests that are over go away every hour, also when nobody asks again", async () => {
  const [old, open] = [await asks("/cli/start", { name: "old", scopes: ["upload"], days: 1 }), await asks("/cli/start", { name: "open", scopes: ["upload"], days: 1 })];
  await db.prepare("UPDATE cli_requests SET expires_at = unixepoch() WHERE code = ?").bind(old.user_code).run();
  for (const worker of ["accounts", "accounts-as-deployed"]) {
    assert.equal((await (await mf.getWorker(worker)).scheduled({ scheduledTime: new Date(), cron: "41 * * * *" })).outcome, "ok");
    const { results } = await db.prepare("SELECT code FROM cli_requests WHERE code IN (?, ?)").bind(old.user_code, open.user_code).all();
    assert.deepEqual(results, [{ code: open.user_code }], worker);
  }
});

test("a program can ask only for what a token can have", async () => {
  for (const more of [{ name: "" }, { name: "a\nb" }, { days: 0 }, { days: 366 }, { days: "1" }, { scopes: [] }, { scopes: ["root"] }, { scopes: ["upload", "upload"] }, { scopes: "upload" }, { org: "A B" }, { org: "acme", scopes: ["claim"] }]) {
    const answer = await program(more);
    assert.deepEqual([answer.status, answer.error], [400, "invalid_request"], JSON.stringify(more));
  }
  for (const body of [null, {}, { device_code: 7 }, { device_code: "x" }]) assert.equal((await asks("/cli/token", body)).error, "expired_token");
  assert.equal((await asks("/cli/start", { name: "x".repeat(3000) })).status, 400);
});

test("without a sender address no code is offered or sent", async () => {
  const { accountPage } = await import("../accounts/src/pages.js");
  const html = await accountPage({ id: "a", login: "a", avatar: 0 }, [], [], { firstAvatar: 0, authenticator: null, primary: null, canMail: false }).text();
  assert.match(html, /not available yet/);
  assert.doesNotMatch(html, /action="\/account\/emails"/);

  // Until we can send mail, the app is what approves an address that a service has verified.
  claims.google = { sub: "g-8160", name: "Mailless", email: "mailless@acme.test", email_verified: true };
  await signInWith("google");
  const cookie = await signIn(8160, "mailless-gh", { email: "mailless@home.test", more: ["mailless@acme.test"] });
  const ask = async (path, fields) => {
    const body = new URLSearchParams(fields).toString();
    const answer = await call("browser", `${SITE}${path}`, {
      method: "POST",
      body,
      headers: { cookie, "x-test-origin": SITE, "x-test-deployed": "yes", "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length) },
    });
    return { status: answer.status, html: await answer.text() };
  };
  await mails();
  assert.equal((await ask("/account/emails", { kind: "add", email: "new-8160@mail.test" })).status, 503);
  const fields = { kind: "add", email: "mailless@home.test" };
  const asked = await ask("/account/emails", fields);
  assert.deepEqual([asked.status, askedFor(asked.html).inboxes], [200, []]);
  assert.equal((await ask("/account/emails/confirm", fields)).status, 400);
  assert.equal((await ask("/account/emails/confirm", { ...fields, code: await appCode("Mailless (Google)") })).status, 303);
  assert.doesNotMatch((await view("/account", cookie)).html, /Not used yet/);
  assert.deepEqual(await mails(), []);
});

/** A sign-in with GitHub that must not succeed. */
async function failSignIn() {
  const { status, cookie, html } = await signInWith("github");
  assert.equal(cookie, undefined);
  return { status, html };
}

test("nothing changes when GitHub does not show the organizations", async () => {
  const cookie = await signIn(531, "shy");
  memberships = null;
  const { status, html } = await show("github", cookie);
  memberships = [];
  assert.equal(status, 502);
  assert.match(html, /did not show your accounts/);
});

test("GitHub's access is given back however the sign-in ends", async () => {
  await signIn(532, "switched-off");
  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'switched-off'").run();
  givenBack.length = 0;
  profile = { message: "bad" };
  assert.equal((await failSignIn()).status, 502);
  profile = { id: 532, login: "switched-off" };
  assert.equal((await failSignIn()).status, 403);
  await db.prepare("ALTER TABLE identities RENAME TO identities_away").run();
  try {
    assert.equal((await failSignIn()).status, 503);
  } finally {
    await db.prepare("ALTER TABLE identities_away RENAME TO identities").run();
  }
  assert.deepEqual(givenBack, Array(3).fill(["token", "gho_x"]));
});

test("a name that changed hands at GitHub does not take the org along", async () => {
  const first = await tokenFor(await signIn(510, "handle"));
  await proveDomain("handle", "handle");
  assert.equal((await claimOnly(first, "handle")).status, 201);
  // Someone else has the name now, and the first person has another.
  const second = await tokenFor(await signIn(511, "handle"));
  assert.deepEqual(await status(claimOnly(second, "handle")), [409, "org_taken"]);
  await signIn(510, "renamed");
  assert.equal((await claimOnly(first, "handle")).status, 200, "still the owner");

  // Before a claim, a rename gives up the old name at once.
  const third = await tokenFor(await signIn(512, "early-name"));
  await proveDomain("early-name", "early-name");
  await signIn(512, "later-name");
  assert.deepEqual(await status(claimOnly(third, "early-name")), [403, "org_unproven"]);

  // And so does the new holder's sign-in, when the first person never comes back.
  const org = (id, login) => ({ state: "active", role: "admin", organization: { id, login } });
  const oldCookie = await signIn(513, "swapped");
  const old = await tokenFor(oldCookie);
  for (const slug of ["swapped", "swapped-org", "kept-org"]) await proveDomain("swapped", slug);
  await signIn(514, "swapped");
  assert.deepEqual(await status(claimOnly(old, "swapped")), [403, "org_unproven"]);
  memberships = [org(6010, "swapped-org"), org(6011, "kept-org")];
  profile = { id: 513, login: "elsewhere" };
  await show("github", oldCookie);
  memberships = [org(6012, "swapped-org"), org(6011, "kept-org")];
  await show("github", await signIn(515, "new-owner"));
  memberships = [];
  assert.deepEqual(await status(claimOnly(old, "swapped-org")), [403, "org_unproven"]);
  assert.equal((await claimOnly(old, "kept-org")).status, 201);
});

test("a name that no domain can have gets no claim button", async () => {
  const { html } = await view("/orgs", await signIn(516, "jo_bigco"));
  assert.doesNotMatch(html, /<button[^>]*>Claim/);
  assert.match(html, /only letters, digits and hyphens count/);
});

test("a domain ending cannot be claimed, even with the GitHub account", async () => {
  const token = await tokenFor(await signIn(520, "museum"));
  for (const slug of ["museum", "photography", "xn--p1ai", "xn--anything", "co_op", "com"]) {
    const expected = slug === "co_op" ? 201 : 409;
    assert.equal((await claim(token, slug)).status, expected, slug);
  }
});

test("a race for one org has one winner", async () => {
  const tokens = [await tokenFor(await signIn(10, "r1")), await tokenFor(await signIn(11, "r2"))];
  const codes = await Promise.all(
    ["race_org", "race-org", "race_org", "race-org"].map(async (slug, i) => (await claim(tokens[i % 2], slug)).status),
  );
  assert.equal(codes.filter((code) => code === 201).length, 1);
  const owners = await db.prepare("SELECT count(*) AS n FROM org_members WHERE org IN ('race_org', 'race-org')").first();
  assert.equal(owners.n, 1);
});

test("one-org tokens, revoked tokens and expired tokens are held to their limits", async () => {
  const cookie = await signIn(4, "di");
  const full = await tokenFor(cookie);
  for (const slug of ["di-one", "di-two"]) assert.equal((await claim(full, slug)).status, 201);
  const limited = await tokenFor(cookie, { name: "ci", org: "di-one" });
  assert.equal((await publish(limited, "di-one", "p.a")).status, 201);
  assert.deepEqual(await status(publish(limited, "di-two", "p.a")), [403, "not_an_org_member"]);
  assert.deepEqual(await status(claim(limited, "di-three")), [403, "forbidden"]);
  assert.equal(await tokenFor(cookie, { org: "acme" }), undefined);
  assert.equal(await tokenFor(cookie, { days: "9999" }), undefined);

  const { id } = await db.prepare("SELECT id FROM tokens WHERE name = 'ci'").first();
  await post("/tokens/revoke", await signIn(2, "bo"), { id });
  assert.equal((await publish(limited, "di-one", "p.b")).status, 201, "a stranger cannot revoke it");
  await post("/tokens/revoke", cookie, { id });
  assert.deepEqual(await status(publish(limited, "di-one", "p.c")), [401, "unauthorized"]);
  await db.prepare("UPDATE tokens SET expires_at = 1 WHERE user_id = (SELECT id FROM users WHERE login = 'di')").run();
  assert.deepEqual(await status(publish(full, "di-one", "p.c")), [401, "unauthorized"]);
});

test("sign-in rejects a forged or replayed answer, and forms from other sites", async () => {
  const started = await call("app", `${SITE}/login?with=github`);
  const cookie = cookieFrom(started, "__Host-zpkg_login");
  assert.equal((await call("app", `${SITE}/callback?code=good&state=forged`, { headers: { cookie } })).status, 400);
  assert.equal((await call("app", `${SITE}/callback?code=good&state=x`)).status, 400);
  const session = await signIn(5, "<b>eve</b>");
  assert.equal((await post("/tokens", session, { name: "x", days: "90" }, "https://evil.example")).status, 403);
  const home = await (await call("app", `${SITE}/`, { headers: { cookie: session } })).text();
  assert.ok(!home.includes("<b>eve"));
  await post("/logout", session);
  assert.match(await (await call("app", `${SITE}/`, { headers: { cookie: session } })).text(), /Sign in to zpkg/);
});

test("a renamed GitHub login keeps its account, and its old name gets a new one", async () => {
  await signIn(6, "old-name");
  await signIn(6, "new-name");
  await signIn(7, "old-name");
  const rows = await db.prepare("SELECT login FROM identities WHERE subject IN ('6', '7') ORDER BY subject").all();
  assert.deepEqual(rows.results.map((row) => row.login), ["new-name", "old-name"]);
});

const yankAs = (token, org, name, version, yanked) =>
  call("registry", `${REGISTRY}/v1/packages/${org}/${name}/versions/${version}/yank`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ yanked }),
  });

test("a token does only what it was made for", async () => {
  const cookie = await signIn(12, "ivy");
  const claimer = await tokenFor(cookie, { scope: ["claim"] });
  assert.equal((await claim(claimer, "ivy-co")).status, 201);
  assert.deepEqual(await status(publish(claimer, "ivy-co", "p.a")), [403, "token_scope"]);
  const uploader = await tokenFor(cookie, { scope: ["upload"] });
  assert.equal((await publish(uploader, "ivy-co", "p.a")).status, 201);
  assert.deepEqual(await status(yankAs(uploader, "ivy-co", "p.a", "1.0.0", true)), [403, "token_scope"]);
  assert.deepEqual(await status(claim(uploader, "ivy-two")), [403, "token_scope"]);
  for (const fields of [{ scope: [] }, { scope: ["admin"] }, { scope: ["upload", "admin"] }, { org: "ivy-co", scope: ["claim"] }]) {
    assert.equal(await tokenFor(cookie, fields), undefined, JSON.stringify(fields));
  }
});

test("nobody can publish packages that depend on each other", async () => {
  const cookie = await signIn(1400, "circler");
  const plain = await tokenFor(cookie);
  assert.equal((await claim(plain, "circle-co")).status, 201);
  const send = (token, name, version, needs) => {
    const atto = `[package]\nname = "@circle-co.p.${name}"\n[dependencies]\n${needs.map((need) => `"@circle-co.p.${need}" = "1.0.0"\n`).join("")}`;
    return publish(token, "circle-co", `p.${name}`, version, tarGz(tarEntry("pkg/.atto.pkg.toml", atto)));
  };
  const key = (name) => `metadata/circle-co/p.${name}/versions/1.0.0.json`;
  const bucket = await mf.getR2Bucket("ARTIFACTS", "registry");

  assert.equal((await send(plain, "ping", "1.0.0", ["mid"])).status, 201, "its partner does not exist yet");
  assert.equal((await send(plain, "mid", "1.0.0", ["pong"])).status, 201);
  assert.deepEqual((await (await bucket.get(key("mid"))).json()).dependencies, { "@circle-co.p.pong": "=1.0.0" });
  const uploads = () => db.prepare("SELECT count(*) AS n FROM uploads").first("n");
  const before = await uploads();
  const refused = await send(plain, "pong", "1.0.0", ["ping"]);
  const answer = await refused.json();
  assert.deepEqual([refused.status, answer.error, answer.code], [422, "circular_dependency", "circular_dependency"]);
  assert.match(answer.message, /@circle-co\.p\.mid@1\.0\.0 -> @circle-co\.p\.pong@1\.0\.0 -> @circle-co\.p\.ping@1\.0\.0 -> @circle-co\.p\.mid@1\.0\.0/);
  assert.equal(await bucket.head(key("pong")), null);
  assert.equal(await uploads(), before, "a refused upload does not count");

  // A version from before dependencies were kept: its archive still has them.
  const { dependencies, ...old } = await (await bucket.get(key("mid"))).json();
  await bucket.put(key("mid"), JSON.stringify(old), { customMetadata: (await bucket.head(key("mid"))).customMetadata });
  assert.deepEqual(await status(send(plain, "pong", "1.0.0", ["ping"])), [422, "circular_dependency"]);

  assert.equal(await tokenFor(cookie, { scope: ["upload", "circular"] }), undefined, "no token can allow it");

  // Withdrawing one of them does not open a way around it.
  const yankPing = (yanked) => yankAs(plain, "circle-co", "p.ping", "1.0.0", yanked);
  assert.equal((await yankPing(true)).status, 200);
  assert.equal((await send(plain, "pong", "1.0.0", ["ping"])).status, 201, "nobody can install ping now");
  assert.deepEqual(await status(yankPing(false)), [422, "circular_dependency"]);
  assert.equal((await (await bucket.get(key("ping"))).json()).yanked, true, "still withdrawn");
  assert.equal((await yankAs(plain, "circle-co", "p.pong", "1.0.0", true)).status, 200);
  assert.equal((await yankPing(false)).status, 200);
  assert.deepEqual(await status(yankAs(plain, "circle-co", "p.pong", "1.0.0", false)), [422, "circular_dependency"]);

  // A circle from before this check. What only leads to it is refused too.
  await db.prepare("UPDATE versions SET yanked = 0 WHERE org = 'circle-co' AND name = 'p.pong'").run();
  await db.prepare("UPDATE packages SET created_at = 0 WHERE org = 'circle-co'").run(); // Only three new ones at once.
  assert.deepEqual(await status(send(plain, "top", "1.0.0", ["ping"])), [422, "circular_dependency"]);
  assert.equal((await send(plain, "alone", "1.0.0", [])).status, 201);
});

test("a yank keeps the order of versions and the record of each", async () => {
  const token = await tokenFor(await signIn(13, "jo"));
  await claim(token, "jo-co");
  for (const version of ["1.0.0", "2.0.0"]) assert.equal((await publish(token, "jo-co", "p.a", version)).status, 201);
  const read = (path = "") => call("registry", `${REGISTRY}/v1/packages/jo-co/p.a${path}`).then((r) => r.json());
  const bucket = await mf.getR2Bucket("ARTIFACTS", "registry");
  const record = async () => (await bucket.head("metadata/jo-co/p.a/versions/1.0.0.json")).customMetadata;
  const [before, document] = [await record(), await read("/versions/1.0.0")];
  for (const yanked of [true, false]) assert.equal((await yankAs(token, "jo-co", "p.a", "1.0.0", yanked)).status, 200);
  assert.deepEqual((await read()).versions, ["2.0.0", "1.0.0"]);
  assert.equal((await read()).latest, "2.0.0");
  assert.deepEqual(await record(), { ...before, yanked: "false" });
  assert.deepEqual(await read("/versions/1.0.0"), document);
});

test("a signed release needs the time it was signed with", async () => {
  const signed = (published_at) =>
    publish(OPERATOR, "legacy-co", "signed", "1.0.0", "signed", undefined, { published_at, signatures: [{ key_id: "k" }] });
  for (const time of [undefined, "yesterday", 5]) {
    assert.deepEqual(await status(signed(time)), [422, "invalid_publish_meta"]);
  }
  assert.equal((await signed("2026-12-29T10:00:00Z")).status, 201);
});

/** A key as `zed key generate` makes it, and the signature that `zed publish` sends. */
function signingKey(keyId) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = { key_id: keyId, public_key: base58(publicKey.export({ format: "der", type: "spki" }).subarray(-32)) };
  const signed = (org, [project, name], version, content) => {
    const bytes = Buffer.from(archive(content));
    const meta = { published_at: "2026-12-29T10:00:00Z", vcs_commit: "c".repeat(40) };
    const payload = {
      org, project, name, version, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length,
      format: "tar.gz", vcs_tag: `v${version}`, vcs_commit: meta.vcs_commit, published_at: meta.published_at,
    };
    const signature = base58(sign(null, Buffer.from(JSON.stringify(payload)), privateKey));
    return { ...meta, signatures: [{ key_id: keyId, algorithm: "ed25519", signature_multibase: signature }] };
  };
  return { ...key, signed };
}

function base58(bytes) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let text = "";
  for (let number = BigInt(`0x${bytes.toString("hex")}`); number > 0n; number /= 58n) text = alphabet[Number(number % 58n)] + text;
  return `z${"1".repeat(bytes.findIndex((byte) => byte !== 0))}${text}`;
}

test("an org with a signing key takes only what is signed with it", async () => {
  const owner = await signIn(1500, "signer");
  const token = await tokenFor(owner);
  assert.equal((await claim(token, "signer")).status, 201);
  const send = (version, key, { content = `signer ${version}`, as = content } = {}) =>
    publish(token, "signer", "p.a", version, content, undefined, key?.signed("signer", ["p", "a"], version, as));
  const read = async (path) => (await call("registry", `${REGISTRY}/v1${path}`)).json();
  const keyPage = async (cookie = owner) => view("/keys?org=signer", cookie);
  const add = (cookie, { key_id, public_key }) => post("/keys", cookie, { org: "signer", key_id, public_key });
  const end = (cookie, { key_id }, state) => post("/keys/end", cookie, { org: "signer", key_id, state });
  const [one, two] = [signingKey("one"), signingKey("two")];

  assert.equal((await send("1.0.0")).status, 201);
  assert.equal((await send("1.0.1", one)).status, 201, "a signature that nobody can check yet");
  assert.equal((await read("/packages/signer/p.a/versions/1.0.1")).checks.signatures, "unchecked");
  assert.deepEqual(await read("/orgs/signer/keys"), { keys: [] });
  assert.equal((await read("/packages/signer/p.a")).signing_keys, undefined);
  assert.match((await view("/orgs/signer", owner)).html, /Sign the packages of this organization/);

  // Only an owner can add a key, on the website and soon after signing in.
  const stranger = await signIn(1501, "signer-stranger");
  assert.equal((await keyPage(stranger)).status, 403);
  assert.equal((await add(stranger, one)).status, 403);
  const member = await signIn(1502, "signer-member");
  await db.prepare("INSERT INTO org_members (org, user_id, role) SELECT 'signer', id, 'admin' FROM users WHERE login = 'signer-member'").run();
  assert.equal((await add(member, one)).status, 403);
  assert.doesNotMatch((await view("/orgs/signer", member)).html, /\/keys\?org/);
  const put = await call("registry", `${REGISTRY}/v1/orgs/signer/keys`, { method: "PUT", body: "{}", headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual([put.status, (await put.json()).error], [403, "forbidden"]);
  const sessions = (change) => db.prepare(`UPDATE sessions SET created_at = created_at ${change} WHERE user_id = (SELECT id FROM users WHERE login = 'signer')`).run();
  await sessions("- 601");
  assert.equal((await add(owner, one)).status, 403);
  assert.match((await keyPage()).html, /sign-in from the last 10 minutes/);
  await sessions("+ 601");
  for (const bad of [{ key_id: "a/b" }, { key_id: "" }, { public_key: "zabc" }, { public_key: one.public_key.slice(1) }]) {
    assert.equal((await add(owner, { ...one, ...bad })).status, 409, JSON.stringify(bad));
  }
  assert.deepEqual(await read("/orgs/signer/keys"), { keys: [] });

  assert.equal((await add(owner, one)).status, 303);
  assert.ok((await keyPage()).html.includes(one.public_key));
  const { keys } = await read("/orgs/signer/keys");
  assert.deepEqual(keys.map(({ key_id, algorithm, public_key_multibase, state }) => [key_id, algorithm, public_key_multibase, state]), [["one", "ed25519", one.public_key, "active"]]);
  assert.deepEqual((await read("/packages/signer/p.a")).signing_keys, keys);
  assert.ok((await read("/packages/signer/p.a/versions/1.0.0")).registry_received_at < keys[0].enrolled_at);

  // A token alone is no longer enough, and nothing of a refused upload is kept.
  const bucket = await mf.getR2Bucket("ARTIFACTS", "registry");
  const uploads = () => db.prepare("SELECT count(*) AS n FROM uploads").first("n");
  const before = await uploads();
  assert.deepEqual(await status(send("2.0.0")), [422, "signature_required"]);
  assert.deepEqual(await status(send("2.0.0", two)), [422, "invalid_signature"]);
  assert.deepEqual(await status(send("2.0.0", one, { content: "changed", as: "signer 2.0.0" })), [422, "invalid_signature"]);
  assert.equal(await bucket.head("metadata/signer/p.a/versions/2.0.0.json"), null);
  assert.equal(await uploads(), before);
  assert.equal((await send("2.0.0", one)).status, 201);
  assert.equal((await read("/packages/signer/p.a/versions/2.0.0")).checks.signatures, "checked");
  assert.match((await view("/orgs/signer")).html, /refuses one that is not/, "anybody can see the keys");

  // Another key takes over. The same key cannot come back.
  assert.equal((await add(owner, two)).status, 303);
  assert.equal((await end(member, one, "retired")).status, 404);
  assert.equal((await end(owner, one, "active")).status, 404);
  assert.equal((await end(owner, one, "retired")).status, 303);
  assert.equal((await add(owner, { ...one, key_id: "three" })).status, 409);
  assert.deepEqual(await status(send("2.0.1", one)), [422, "invalid_signature"]);
  assert.equal((await send("2.0.1", two)).status, 201);
  assert.equal((await end(owner, one, "revoked")).status, 303, "it turned out to be stolen");
  assert.match((await read("/orgs/signer/keys")).keys[0].revoked_reason, /^reported as stolen on \d{4}-/);
  assert.match((await view("/orgs/signer", owner)).html, /added the signing key <code>two<\/code>/);

  // Without the keys nobody can tell whether a signature is missing, so no new version is offered.
  await db.prepare("ALTER TABLE org_keys RENAME TO org_keys_gone").run();
  try {
    assert.equal((await call("registry", `${REGISTRY}/v1/packages/signer/p.a`)).status, 503);
    assert.equal((await call("registry", `${REGISTRY}/v1/packages/signer/p.a/versions/2.0.1`)).status, 200);
  } finally {
    await db.prepare("ALTER TABLE org_keys_gone RENAME TO org_keys").run();
  }
});

test("repeating a publish repairs a version that was stored but not recorded", async () => {
  assert.equal((await publish(OPERATOR, "legacy-co", "repair")).status, 201);
  await db.prepare("DELETE FROM versions WHERE name = 'repair'").run();
  assert.equal((await publish(OPERATOR, "legacy-co", "repair")).status, 409);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM versions WHERE name = 'repair'").first()).n, 1);
});

test("the list of changes pages through every version once", async () => {
  const seen = [];
  for (let after = 0; after !== null; ) {
    const page = await (await call("registry", `${REGISTRY}/v1/changes?limit=2&after=${after}`)).json();
    assert.ok(page.items.length <= 2);
    seen.push(...page.items);
    after = page.next;
  }
  const { results } = await db.prepare("SELECT org, name, version, sha256, size FROM versions WHERE org <> 'terraform' ORDER BY rowid").all();
  assert.deepEqual(seen.map(({ seq, yanked, ...rest }) => rest), results);
  assert.equal(seen.find((item) => item.name === "net.http_cli").yanked, true);
  assert.deepEqual(Object.keys(seen[0]).sort(), ["name", "org", "seq", "sha256", "size", "version", "yanked"]);
});

test("a version that was taken down leaves the list, and its number is not used again", async () => {
  const changes = async (after) => (await (await call("registry", `${REGISTRY}/v1/changes?limit=1000&after=${after}`)).json()).items;
  assert.equal((await publish(OPERATOR, "legacy-co", "gone")).status, 201);
  const [{ seq }] = (await changes(0)).slice(-1);
  await db.prepare("UPDATE versions SET removed_at = unixepoch() WHERE name = 'gone'").run();
  assert.deepEqual(await changes(seq - 1), []);
  assert.equal((await publish(OPERATOR, "legacy-co", "after-gone")).status, 201);
  assert.deepEqual((await changes(seq)).map((item) => item.name), ["after-gone"]);

  for (const yanked of [true, false]) {
    const response = await call("registry", `${REGISTRY}/v1/packages/legacy-co/gone/versions/1.0.0/yank`, {
      method: "POST",
      headers: { authorization: `Bearer ${OPERATOR}` },
      body: JSON.stringify({ yanked }),
    });
    assert.equal(response.status, 404);
  }
});

test("a refused version leaves no file behind", async () => {
  const bucket = await mf.getR2Bucket("ARTIFACTS", "registry");
  const files = async () => (await bucket.list({ prefix: "artifacts/" })).objects.length;
  assert.equal((await publish(OPERATOR, "legacy-co", "once")).status, 201);
  const before = await files();
  assert.equal((await publish(OPERATOR, "legacy-co", "once", "1.0.0", "other bytes")).status, 409);
  assert.equal(await files(), before);
});

/** As if everything this person has published had happened so much earlier. */
async function earlier(login, seconds) {
  const who = `(SELECT id FROM users WHERE login = '${login}')`;
  await db.prepare(`UPDATE uploads SET at = at - ${seconds} WHERE user_id = ${who}`).run();
  await db.prepare(`UPDATE packages SET created_at = created_at - ${seconds} WHERE created_by = ${who}`).run();
}
const refused = async (promise) => {
  const response = await promise;
  const { error, detail } = await response.json();
  return [response.status, error, detail.split(". ")[0], Number(response.headers.get("retry-after"))];
};
const near = (actual, expected) => assert.ok(actual <= expected && actual > expected - 60, `${actual} is not just below ${expected}`);

test("one account publishes 5 versions an hour and 100 a week", async () => {
  const token = await tokenFor(await signIn(14, "kim"));
  await claim(token, "kim-co");
  for (let n = 1; n <= 5; n += 1) assert.equal((await publish(token, "kim-co", "p.a", `1.0.${n}`)).status, 201);
  const [code, error, detail, wait] = await refused(publish(token, "kim-co", "p.a", "1.0.6"));
  assert.deepEqual([code, error, detail], [429, "version_limit", "one account may publish 5 versions in 1 hour"]);
  near(wait, 3600);
  assert.deepEqual(await status(publish(token, "kim-co", "p.a", "1.0.1")), [409, "version_already_published"], "nothing new, so no limit");
  assert.deepEqual(await status(publish(token, "kim-co", "p.new")), [429, "version_limit"]);
  assert.deepEqual(await status(publish(token, "kim-co", "p.a", "1.0.6", Buffer.from("not an archive"))), [429, "version_limit"], "asked before the scan");
  assert.equal(await db.prepare("SELECT 1 FROM packages WHERE name = 'p.new'").first(), null, "a refused upload reserves no name");

  const other = await tokenFor(await signIn(15, "lou"));
  await claim(other, "lou-co");
  assert.equal((await publish(other, "lou-co", "p.a")).status, 201, "another account has its own limit");

  await earlier("kim", 3601);
  assert.equal((await publish(token, "kim-co", "p.a", "1.0.6")).status, 201);
  await earlier("kim", 3601);
  await db.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 94)
     INSERT INTO uploads (id, user_id, at, size) SELECT 'kim-' || i, u.id, unixepoch() - 86400, 1 FROM n, users u WHERE u.login = 'kim'`,
  ).run();
  const [, , week, days] = await refused(publish(token, "kim-co", "p.a", "1.0.7"));
  assert.equal(week, "one account may publish 100 versions in 7 days");
  near(days, 6 * 86400);
  await earlier("kim", 7 * 86400);
  assert.equal((await publish(token, "kim-co", "p.a", "1.0.7")).status, 201);
  const { left } = await db.prepare("SELECT count(*) AS left FROM uploads JOIN users u ON u.id = user_id WHERE u.login = 'kim'").first();
  assert.equal(left, 1, "what no longer counts is deleted");
});

test("one account publishes 3 new packages in 20 minutes, 10 a day and 20 a week", async () => {
  const token = await tokenFor(await signIn(16, "max"));
  await claim(token, "max-co");
  let made = 0;
  const fresh = () => publish(token, "max-co", `p.n${(made += 1)}`);
  const limit = async (expected, seconds) => {
    const [code, error, detail, wait] = await refused(fresh());
    assert.deepEqual([code, error, detail], [429, "package_limit", `one account may publish ${expected}`]);
    near(wait, seconds);
  };
  for (let n = 0; n < 3; n += 1) assert.equal((await fresh()).status, 201);
  await limit("3 new packages in 20 minutes", 1200);
  assert.equal((await publish(token, "max-co", "p.n1", "1.1.0")).status, 201, "a package that exists can still get a version");

  for (let n = 3; n < 10; n += 1) {
    await earlier("max", 3601);
    assert.equal((await fresh()).status, 201);
  }
  await earlier("max", 3601);
  await limit("10 new packages in 1 day", 86400 - 8 * 3601);
  for (let n = 10; n < 20; n += 1) {
    await earlier("max", n === 10 ? 86400 : 3601);
    assert.equal((await fresh()).status, 201);
  }
  await earlier("max", 86400);
  assert.match((await refused(fresh()))[2], /20 new packages in 7 days/);
});

test("uploads at the same time cannot pass the limits together", async () => {
  const token = await tokenFor(await signIn(17, "ned"));
  await claim(token, "ned-co");
  const all = async (uploads) => (await Promise.all(uploads)).map((response) => response.status).sort();
  const packages = await all(Array.from({ length: 8 }, (_, n) => publish(token, "ned-co", `p.n${n}`)));
  assert.deepEqual(packages, [201, 201, 201, 429, 429, 429, 429, 429]);
  const { name } = await db.prepare("SELECT name FROM packages WHERE org = 'ned-co' LIMIT 1").first();
  const versions = await all(Array.from({ length: 8 }, (_, n) => publish(token, "ned-co", name, `2.0.${n}`)));
  assert.deepEqual(versions, [201, 201, 429, 429, 429, 429, 429, 429]);
});

test("one account publishes 1 GiB a day, and the operator has no limit", async () => {
  const token = await tokenFor(await signIn(18, "oda"));
  await claim(token, "oda-co");
  assert.equal((await publish(token, "oda-co", "p.a")).status, 201);
  await db.prepare(`UPDATE uploads SET size = ${1024 ** 3} WHERE user_id = (SELECT id FROM users WHERE login = 'oda')`).run();
  const [code, error, detail, wait] = await refused(publish(token, "oda-co", "p.a", "1.0.1"));
  assert.deepEqual([code, error, detail], [429, "daily_limit", "one account may publish 1 GiB in 1 day"]);
  near(wait, 86400);
  await earlier("oda", 86401);
  assert.equal((await publish(token, "oda-co", "p.a", "1.0.1")).status, 201);
  for (let n = 0; n < 7; n += 1) assert.equal((await publish(OPERATOR, "legacy-co", `many${n}`)).status, 201);
});

// Every page view is another reader, so that the limit for one address does not count them together.
let readers = 0;
const view = async (path, cookie) => {
  readers += 1;
  const address = `10.0.${readers >> 8}.${readers & 255}`;
  const response = await call("app", `${SITE}${path}`, { headers: { cookie: cookie ?? "", "cf-connecting-ip": address } });
  return { status: response.status, headers: response.headers, html: await response.text() };
};

test("a person claims an org, and withdraws and restores a version on the website", async () => {
  const ann = await signIn(9001, "site-ann");
  assert.match((await view("/", ann)).html, /None yet/);
  await proveLogin("site-ann", "site-acme");
  assert.match((await view("/orgs", ann)).html, /Claim @site-acme<\/button>/);
  const claimed = await claimHere(ann, "@site-acme");
  assert.equal(claimed.headers.get("location"), "/orgs/site-acme");
  const token = await tokenFor(ann);
  assert.equal((await publish(token, "site-acme", "net.http")).status, 201);

  const id = (await db.prepare("SELECT id FROM orgs WHERE slug = 'site-acme'").first()).id;
  const org = await view("/orgs/site-acme", ann);
  assert.ok(org.html.includes(`zpkg-verify=${id}`));
  assert.match(org.html, /site-ann/);
  assert.match(org.html, /published <code>net.http@1.0.0<\/code>/);
  assert.match(org.html, /href="\/packages\/site-acme\/net\.http"/, "the org's page lists its packages");
  assert.match((await view("/", ann)).html, /@site-acme\.net\.http/);
  // With an org and a package, the way to another org stays.
  for (const path of ["/", "/publish"]) assert.match((await view(path, ann)).html, /<a class="button" href="\/orgs#new">Create new org<\/a>/, path);
  assert.match((await view("/orgs", ann)).html, /<td>owner<\/td>.*<h2 id="new">Create new org<\/h2>/s);

  const fields = { org: "site-acme", name: "net.http", version: "1.0.0" };
  const read = async () =>
    (await call("registry", `${REGISTRY}/v1/packages/site-acme/net.http/versions/1.0.0`)).json();
  for (const [yanked, word] of [["yes", "Restore"], ["no", "Withdraw"]]) {
    const done = await post("/packages/yank", ann, { ...fields, yanked });
    assert.equal(done.status, 303);
    assert.equal(done.headers.get("location"), "/packages/site-acme/net.http");
    assert.equal((await read()).yanked ?? false, yanked === "yes");
    assert.ok((await view("/packages/site-acme/net.http", ann)).html.includes(`<button>${word}</button>`));
  }
});

test("anybody can read how to connect an AI tool, and a token for it may only read", async () => {
  const open = await view("/mcp");
  assert.equal(open.status, 200);
  assert.match(open.html, /claude mcp add --transport http zpkg https:\/\/mcp\.zpkg\.net\/mcp/);
  assert.match(open.html, /You need an account/);
  const ann = await signIn(9001, "site-ann");
  assert.doesNotMatch((await view("/mcp", ann)).html, /You need an account/);
  const ticked = (html) => [...html.matchAll(/name="scope" value="([\w:]+)" checked/g)].map(([, scope]) => scope);
  assert.deepEqual(ticked((await view("/tokens?for=mcp", ann)).html), ["mcp:read"]);
  assert.deepEqual(ticked((await view("/tokens", ann)).html), ["packages:create", "packages:publish"]);

  const made = await (await post("/tokens", ann, { name: "AI tool", org: "", days: "90", scope: "mcp:read" })).text();
  const [token] = /zpkg_[\w-]{43}/.exec(made);
  assert.deepEqual(await status(publish(token, "site-acme", "net.http", "9.0.0")), [403, "token_scope"]);
});

const idIn = (html, login) => html.match(new RegExp(`<td>${login}(?: \\(you\\))?</td>(?:(?!</tr>).)*name="member" value="([^"]+)"`, "s"))?.[1];
const nameOf = async (login) => (await db.prepare("SELECT username FROM users WHERE login = ?").bind(login).first()).username;
const stale = (login, change = "- 601") => db.prepare(`UPDATE sessions SET created_at = created_at ${change} WHERE user_id = (SELECT id FROM users WHERE login = ?)`).bind(login).run();

test("an owner invites somebody by email, who joins as a member and can be made an owner", async () => {
  const boss = await signIn(7601, "crew-boss");
  assert.equal((await claim(await tokenFor(boss), "crew-co")).status, 201);
  assert.match((await view("/orgs/crew-co", boss)).html, /<td>crew-boss \(you\)<\/td>.*<option selected>owner<\/option>/s, "whoever claims it is its owner");
  await mails();
  const ask = (fields, cookie = boss) => post("/members/invite", cookie, { org: "crew-co", role: "member", ...fields });
  await stale("crew-boss");
  assert.equal((await ask({ email: "mate@crew.test" })).status, 403, "a stolen cookie is not enough");
  await stale("crew-boss", "+ 601");
  assert.match(await (await ask({ email: "Mate@crew.test" })).text(), /We wrote to <strong>mate@crew\.test/);
  const [mail] = await mails();
  assert.equal(mail.to, "mate@crew.test");
  const path = mail.text.match(/https:\/\/app\.zpkg\.net(\/invites\/[0-9a-f-]{36})/)[1];
  const id = path.split("/").at(-1);

  const outside = await view(path);
  assert.match(outside.html, /Sign in to an account with the email address/);
  assert.doesNotMatch(outside.html, /crew-co|mate@/);
  const thief = await signIn(7602, "crew-thief");
  assert.deepEqual([(await view(path, thief)).status, (await post("/invites/accept", thief, { id })).status], [404, 404], "the link alone is worth nothing");

  const mate = await signIn(7603, "crew-mate", { email: "mate@crew.test" });
  assert.match((await view("/", mate)).html, /You are invited to join <code>@crew-co<\/code> as a member/);
  assert.match((await view(path, mate)).html, /Join as a member/);
  assert.equal((await post("/invites/accept", mate, { id })).headers.get("location"), "/orgs/crew-co#members");
  const seen = (await view("/orgs/crew-co", mate)).html;
  assert.doesNotMatch(seen, /Invite somebody|action="\/members\/role"/);
  assert.match(seen, /joined as <code>member<\/code>/);
  assert.doesNotMatch((await view("/", mate)).html, /You are invited/);

  const mateId = idIn((await view("/orgs/crew-co", boss)).html, "crew-mate");
  assert.equal((await post("/members/role", mate, { org: "crew-co", member: mateId, role: "owner" })).status, 403);
  assert.equal((await post("/members/role", boss, { org: "crew-co", member: mateId, role: "owner" })).status, 303);
  assert.match((await view("/orgs/crew-co", mate)).html, /Invite somebody/);
  const bossId = idIn((await view("/orgs/crew-co", mate)).html, "crew-boss");
  assert.equal((await post("/members/remove", mate, { org: "crew-co", member: bossId })).status, 303);
  assert.equal((await view("/orgs/crew-co", boss)).status, 404, "nothing published, so it is not public either");
  assert.equal((await post("/members/remove", mate, { org: "crew-co", member: mateId })).status, 409, "the last owner stays");
});

test("an invitation works when no message can be sent", async () => {
  const boss = await signIn(7611, "mute-boss");
  await claim(await tokenFor(boss), "mute-co");
  const html = await (await post("/members/invite", boss, { org: "mute-co", role: "admin", email: "hostmaster@mute.test" })).text();
  const path = html.match(/pass on this address yourself.*?(\/invites\/[0-9a-f-]{36})/s)[1];
  const guest = await signIn(7612, "mute-guest", { email: "hostmaster@mute.test" });
  assert.match((await view(path, guest)).html, /Join as an admin/);
  assert.match((await view(path, boss)).html, /Pass on this address to hostmaster@mute\.test/);
  assert.equal((await post("/invites/decline", guest, { id: path.split("/").at(-1) })).status, 303);
  assert.equal((await view(path, guest)).status, 404);
});

test("a token makes new packages, new versions and other changes only with the permission for each", async () => {
  const cookie = await signIn(7621, "fine-ann");
  assert.equal((await claim(await tokenFor(cookie), "fine-co")).status, 201);
  const only = (...scope) => tokenFor(cookie, { scope });
  const [maker, releaser] = [await only("packages:create"), await only("packages:publish")];
  assert.deepEqual(await status(publish(releaser, "fine-co", "p.a")), [403, "token_scope"]);
  assert.equal(await db.prepare("SELECT 1 FROM packages WHERE org = 'fine-co'").first(), null, "a refused upload reserves no name");
  assert.equal((await publish(maker, "fine-co", "p.a")).status, 201);
  assert.deepEqual(await status(publish(maker, "fine-co", "p.a", "1.0.1")), [403, "token_scope"]);
  assert.equal((await publish(releaser, "fine-co", "p.a", "1.0.1")).status, 201);
  assert.deepEqual(await status(yankAs(releaser, "fine-co", "p.a", "1.0.1", true)), [403, "token_scope"]);
  assert.equal((await yankAs(await only("packages:modify"), "fine-co", "p.a", "1.0.1", true)).status, 200);

  await stale("fine-ann");
  for (const scope of ["packages:admin", "orgs:modify", "orgs:admin"]) assert.equal(await only(scope), undefined, `${scope} needs a new sign-in`);
  assert.match(await only("packages:publish"), /^zpkg_/);
  await stale("fine-ann", "+ 601");
  assert.match((await view("/tokens", cookie)).html, /<code title="Create new packages">packages:create<\/code>/);
});

const askAs = async (token, method, path, body) => {
  const response = await call("registry", `${REGISTRY}/v1/${path}`, { method, headers: { ...(token && { authorization: `Bearer ${token}` }) }, ...(body && { body: JSON.stringify(body) }) });
  return { status: response.status, ...(await response.json()) };
};

test("a token manages members as far as its permissions and its person's role go", async () => {
  const boss = await signIn(7631, "api-boss");
  assert.equal((await claim(await tokenFor(boss), "api-co")).status, 201);
  const guest = await signIn(7632, "api-guest", { email: "guest@api.test" });
  const name = await nameOf("api-guest");
  const [all, modify, other] = [await tokenFor(boss, { scope: ["orgs:modify", "orgs:admin"] }), await tokenFor(boss, { scope: ["orgs:modify"] }), await tokenFor(boss, { scope: ["mcp:write"] })];
  const refusal = async (...args) => { const { status: code, error } = await askAs(...args); return [code, error]; };

  assert.deepEqual(await refusal(null, "GET", "orgs/api-co/members"), [401, "unauthorized"]);
  assert.deepEqual(await refusal(OPERATOR, "GET", "orgs/api-co/members"), [403, "forbidden"]);
  assert.deepEqual(await refusal(other, "GET", "orgs/api-co/members"), [403, "token_scope"]);
  assert.deepEqual(await refusal(await tokenFor(guest, { scope: ["orgs:modify"] }), "GET", "orgs/api-co/members"), [403, "not_an_org_member"]);
  assert.deepEqual(await refusal(modify, "POST", "orgs/api-co/invites", { email: "guest@api.test", role: "admin" }), [403, "token_scope"]);
  assert.deepEqual(await refusal(modify, "POST", "orgs/api-co/invites", { email: "no address" }), [422, "invalid_email"]);

  const made = await askAs(modify, "POST", "orgs/api-co/invites", { email: "guest@api.test" });
  assert.deepEqual([made.status, made.role, made.mailed, made.page], [201, "member", false, `${SITE}/invites/${made.id}`]);
  assert.deepEqual(await refusal(modify, "POST", "orgs/api-co/invites", { email: "guest@api.test" }), [409, "already_invited"]);
  assert.equal((await askAs(modify, "DELETE", `orgs/api-co/invites/${made.id}`)).status, 200);
  const again = await askAs(modify, "POST", "orgs/api-co/invites", { email: "guest@api.test" });
  assert.equal((await post("/invites/accept", guest, { id: again.id })).status, 303);

  assert.deepEqual(await refusal(modify, "PUT", `orgs/api-co/members/${name}`, { role: "admin" }), [403, "token_scope"]);
  assert.equal((await askAs(all, "PUT", `orgs/api-co/members/${name}`, { role: "admin" })).status, 200);
  const listed = await askAs(modify, "GET", "orgs/api-co/members");
  assert.deepEqual([listed.your_role, listed.members.map(({ role }) => role), listed.invites], ["owner", ["owner", "admin"], []]);
  assert.deepEqual(await refusal(modify, "DELETE", `orgs/api-co/members/${name}`), [403, "token_scope"], "an admin takes the larger permission");

  // The permission is there, but the role is not.
  const guestAll = await tokenFor(guest, { scope: ["orgs:modify", "orgs:admin"] });
  assert.deepEqual(await refusal(guestAll, "PUT", `orgs/api-co/members/${name}`, { role: "owner" }), [403, "role_too_low"]);
  const bossName = await nameOf("api-boss");
  assert.deepEqual(await refusal(guestAll, "DELETE", `orgs/api-co/members/${bossName}`), [403, "role_too_low"]);
  assert.deepEqual(await refusal(all, "DELETE", `orgs/api-co/members/${bossName}`), [409, "last_owner"]);
  assert.equal((await askAs(all, "DELETE", `orgs/api-co/members/${name}`)).status, 200);
  assert.deepEqual(await refusal(guestAll, "GET", "orgs/api-co/members"), [403, "not_an_org_member"]);
  assert.deepEqual(await refusal(all, "DELETE", `orgs/api-co/members/${name}`), [404, "no_such_member"]);

  assert.equal((await claim(await tokenFor(boss), "api-two")).status, 201);
  const one = await tokenFor(boss, { org: "api-co", scope: ["orgs:modify"] });
  assert.deepEqual([(await askAs(one, "GET", "orgs/api-co/members")).status, await refusal(one, "GET", "orgs/api-two/members")], [200, [403, "not_an_org_member"]]);
});

test("a token moves a package to another name, and back", async () => {
  const cookie = await signIn(7641, "api-mover");
  const plain = await tokenFor(cookie);
  for (const slug of ["move-one", "move-two"]) assert.equal((await claim(plain, slug)).status, 201);
  assert.equal((await publish(plain, "move-one", "net.http")).status, 201);
  const mover = await tokenFor(cookie, { scope: ["packages:admin"] });
  const path = "packages/move-one/net.http/move";
  const refusal = async (...args) => { const { status: code, error } = await askAs(...args); return [code, error]; };
  assert.deepEqual(await refusal(plain, "POST", path, { to: "@move-two.net.http" }), [403, "token_scope"]);
  assert.deepEqual(await refusal(mover, "POST", path, { to: "nonsense" }), [422, "invalid_name"]);
  assert.deepEqual(await refusal(await tokenFor(cookie, { org: "move-one", scope: ["packages:admin"] }), "POST", path, { to: "@move-two.net.http" }), [403, "not_an_org_member"]);
  assert.deepEqual(await refusal(mover, "DELETE", path), [409, "no_such_move"]);
  const moved = await askAs(mover, "POST", path, { to: "@move-two.net.http" });
  assert.deepEqual([moved.status, moved.package, moved.moved_to, moved.done], [200, "@move-one.net.http", "@move-two.net.http", true]);
  assert.deepEqual(await status(publish(plain, "move-one", "net.http", "1.0.1")), [409, "package_moved"]);
  assert.equal((await askAs(mover, "DELETE", path)).status, 200);
  assert.equal((await publish(plain, "move-one", "net.http", "1.0.1")).status, 201);
  const stranger = await tokenFor(await signIn(7642, "api-stranger"), { scope: ["packages:admin"] });
  assert.deepEqual(await refusal(stranger, "POST", path, { to: "@move-two.net.http" }), [403, "not_an_owner"]);
});

test("a person publishes a file on the website", async () => {
  const ann = await signIn(9001, "site-ann");
  assert.match((await view("/publish?org=site-acme", ann)).html, /<option value="site-acme" selected>/);
  for (const from of ["file", "tag", "url"]) {
    assert.match((await view(`/publish?from=${from}`, ann)).html, new RegExp(`name="from" value="${from}"`));
  }
  assert.match((await view("/publish", await signIn(9003, "site-new"))).html, /<a href="\/orgs">Claim an org<\/a>/);
  const send = async (fields) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ from: "file", org: "site-acme", project: "net", name: "web", version: "1.0.0", tag: "v1.0.0", repository: "https://github.com/site-acme/x", ...fields })) form.set(name, value);
    form.set("file", new Blob([archive("from a browser")]), "web.tar.gz");
    const encoded = new Response(form);
    const body = Buffer.from(await encoded.arrayBuffer());
    return call("browser", `${SITE}/publish`, {
      method: "POST", body,
      headers: { cookie: ann, "x-test-origin": SITE, "content-type": encoded.headers.get("content-type"), "content-length": String(body.length) },
    });
  };
  const wrong = await send({ sha256: "0".repeat(64) });
  assert.equal(wrong.status, 422);
  assert.match(await wrong.text(), /Nothing was published.*and not the one you gave/s);
  assert.equal((await send({})).headers.get("location"), "/packages/site-acme/net.web");
  assert.match((await view("/orgs/site-acme", ann)).html, /@site-acme\.net\.web/);
  const version = await (await call("registry", `${REGISTRY}/v1/packages/site-acme/net.web/versions/1.0.0`)).json();
  assert.deepEqual(version.checks, { repository: "proven", vcs_tag: "unchecked" });
});

test("someone outside the org sees and changes nothing there", async () => {
  const eve = await signIn(9002, "site-eve");
  for (const [path, expected] of [["/orgs/site-acme", 200], ["/packages/site-acme/net.http", 200], ["/orgs/no-such-org", 404]]) {
    const { status: code, html } = await view(path, eve);
    assert.equal(code, expected, path);
    assert.doesNotMatch(html, /site-ann|zpkg-verify|packages\/yank|<h2>Members/);
  }
  assert.doesNotMatch((await view("/", eve)).html, /site-acme/);
  const fields = { org: "site-acme", name: "net.http", version: "1.0.0", yanked: "yes" };
  assert.equal((await post("/packages/yank", eve, fields)).status, 404);
  assert.equal((await claimHere(eve, "site_acme")).status, 409);
  const row = await db.prepare("SELECT yanked FROM versions WHERE org = 'site-acme'").first();
  assert.equal(row.yanked, 0);
});

test("the website needs a session, and refuses another site's form for every change", async () => {
  const ann = await signIn(9001, "site-ann");
  for (const path of ["/orgs", "/tokens", "/account", "/account/authenticator", "/publish", "/domains", "/settings?org=site-acme", "/show?with=github"]) {
    const { status: code, headers } = await view(path);
    assert.deepEqual([code, headers.get("location")], [303, "/"], path);
  }
  const fields = { org: "site-acme", name: "net.http", version: "1.0.0", yanked: "yes", slug: "x" };
  for (const path of ["/orgs", "/settings", "/comments", "/comments/remove", "/tokens", "/tokens/revoke", "/packages/yank", "/logout", "/account/connect", "/account/emails", "/account/emails/confirm", "/account/emails/stop", "/passkey", "/account/passkeys", "/account/passkeys/save", "/account/passkeys/remove", "/cli/allow", "/cli/refuse", "/account/authenticator", "/account/authenticator/check", "/account/recovery", "/verify", "/domains", "/domains/mail", "/domains/code", "/publish", "/codes", "/codes/cancel", "/codes/use"]) {
    for (const origin of ["https://evil.test", AUTH, "null"]) {
      assert.equal((await post(path, ann, fields, origin)).status, 403, `${path} from ${origin}`);
    }
  }
  for (const path of ["/packages/yank", "/orgs"]) {
    assert.equal((await post(path, "", fields, SITE)).headers.get("location"), "/");
  }
  assert.equal((await db.prepare("SELECT yanked FROM versions WHERE org = 'site-acme'").first()).yanked, 0);
});

test("the registry refuses a switched-off account even when the website asks", async () => {
  const site = (await mf.getWorker("asks-registry")).fetch;
  const eve = await db.prepare("SELECT id FROM users WHERE login = 'site-eve'").first();
  await proveLogin("site-eve", "eve-late");
  const ask = async (userId) =>
    (await site("https://registry.zpkg.net/claim", { method: "POST", body: JSON.stringify({ userId, org: "eve-late" }) })).status;
  await db.prepare("UPDATE users SET disabled_at = 1 WHERE id = ?").bind(eve.id).run();
  assert.equal(await ask(eve.id), 401);
  assert.equal(await ask("nobody"), 401);
  await db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").bind(eve.id).run();
  assert.equal(await ask(eve.id), 201);
});

test("a file in a form changes nothing", async () => {
  const ann = await signIn(9001, "site-ann");
  const form = new FormData();
  form.set("id", new Blob(["x"]), "x");
  const encoded = new Response(form);
  const body = Buffer.from(await encoded.arrayBuffer());
  const response = await call("browser", `${SITE}/tokens/revoke`, {
    method: "POST",
    body,
    headers: { cookie: ann, "x-test-origin": SITE, "content-type": encoded.headers.get("content-type"), "content-length": String(body.length) },
  });
  assert.equal(response.status, 303);
});

test("text from a package or a name cannot become markup", async () => {
  const ann = await signIn(9001, "site-ann");
  const bad = '<img src=x onerror="alert(1)">';
  await db.prepare("UPDATE packages SET description = ?, repo_url = ? WHERE org = 'site-acme'").bind(bad, "javascript:alert(1)").run();
  await db.prepare("UPDATE users SET login = ? WHERE login = 'site-ann'").bind(bad).run();
  for (const path of ["/", "/orgs/site-acme", "/packages/site-acme/net.http"]) {
    const { html, headers } = await view(path, ann);
    assert.doesNotMatch(html, /<img|javascript:/, path);
    assert.match(headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(headers.get("cache-control"), "no-store");
  }
  for (const path of ["/packages", "/organizations", "/packages?q=%22%3E%3Cimg", "/orgs/site-acme", "/packages/site-acme/net.http"]) {
    assert.doesNotMatch((await view(path)).html, /<img|javascript:/, path);
  }
});

test("every page has the mark, and its icon files load without signing in", async () => {
  const { html, headers } = await view("/login");
  assert.match(html, /<p class="mark"><a href="\/"><svg /);
  assert.match(headers.get("content-security-policy"), / img-src 'self';/, "the browser would refuse the icon");
  const linked = [...html.matchAll(/<link rel="[\w -]+"[^>]* href="([^"]+)"|<link rel="[\w -]+" href="([^"]+)"/g)].map((found) => found[1] ?? found[2]);
  assert.deepEqual(linked.sort(), ["/apple-touch-icon.png", "/favicon.ico", "/favicon.svg"]);
  const starts = { "/favicon.svg": ["image/svg+xml", "3c737667"], "/favicon.ico": ["image/x-icon", "00000100"], "/apple-touch-icon.png": ["image/png", "89504e47"] };
  for (const [path, [type, start]] of Object.entries(starts)) {
    const response = await call("app", `${SITE}${path}`);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-type"), type);
    assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, 4).toString("hex"), start, path);
  }
});

test("each way to claim an org has its own tab", async () => {
  const cookie = await signIn(9090, "tab-fan");
  const current = (html) => html.match(/<nav class="tabs".*?<\/nav>/)[0].match(/<a href="([^"]+)" aria-current="page">/)[1];
  const only = { "/orgs": /What do you have\?/, "/orgs?tab=domain": /The domain is the only proof/, "/orgs?tab=name": /Show an account</, "/orgs?tab=code": /action="\/codes\/use"/ };
  for (const path of Object.keys(only)) {
    const { html } = await view(path, cookie);
    assert.equal(current(html), path);
    for (const [other, text] of Object.entries(only)) assert.equal(text.test(html), other === path, `${other} on ${path}`);
    for (const [, tab] of html.matchAll(/href="\/orgs\?tab=(\w+)"/g)) assert.ok(`/orgs?tab=${tab}` in only, tab);
  }
  for (const tab of ["nothing", "constructor", "%22%3E%3Cimg"]) assert.equal(current((await view(`/orgs?tab=${tab}`, cookie)).html), "/orgs");

  // What somebody has shown stands first, and leads on to the second proof.
  await show("github", cookie);
  const { html } = await view("/orgs", cookie);
  assert.match(html, /Names you started to claim.*needs a domain of this name, or an account on a second host\. <a href="\/orgs\?tab=name">Continue<\/a>/s);
});

test("anybody can go from all packages to an org and its packages", async () => {
  const pat = await signIn(9050, "open-pat");
  await proveLogin("open-pat", "open-org");
  await claimHere(pat, "open-org");
  const hidden = await view("/orgs/open-org");
  const missing = await view("/orgs/no-such-org");
  assert.doesNotMatch((await view("/organizations")).html, /open-org/);
  assert.deepEqual([hidden.status, hidden.html], [404, missing.html], "a claimed name without packages is not given away");

  const token = await tokenFor(pat);
  for (const version of ["1.0.0", "1.1.0"]) assert.equal((await publish(token, "open-org", "net.http", version)).status, 201);
  assert.equal((await publish(token, "open-org", "net.gone")).status, 201);
  assert.equal((await post("/packages/yank", pat, { org: "open-org", name: "net.gone", version: "1.0.0", yanked: "yes" })).status, 303);

  const all = await view("/packages?q=open-org");
  assert.match(all.html, /href="\/orgs\/open-org"/);
  assert.match(all.html, /href="\/packages\/open-org\/net\.http"/);
  assert.match((await view("/packages?q=no-such-thing")).html, /Nothing matches/);

  const orgs = await view("/organizations");
  assert.match(orgs.html, /href="\/orgs\/open-org"><code>@open-org<\/code><\/a>.*Verified name<\/span><\/div><\/div><\/td>\s*<td>1<\/td>/);
  assert.doesNotMatch(orgs.html, /open-pat/);
  for (const { html } of [orgs, await view("/"), await view("/organizations", pat)]) {
    assert.match(html, /<nav><a href="\/packages">Packages<\/a> <a href="\/organizations">Organizations<\/a>/);
  }

  const org = await view("/orgs/open-org");
  assert.equal(org.status, 200);
  assert.match(org.html, /@open-org\.net\.http/);
  assert.match(org.html, /This name is verified/);
  assert.doesNotMatch(org.html, /net\.gone|open-pat|zpkg-verify|open-org\.org|for-open-org/);

  const one = await view("/packages/open-org/net.http");
  assert.match(one.html, /<code>1\.1\.0<\/code>/);
  assert.match(one.html, /github\.com\/open-org\/x/);
  assert.doesNotMatch(one.html, /open-pat|packages\/yank/);
  assert.equal((await view("/packages/open-org/net.gone")).status, 404, "nothing of it can be installed");

  await db.prepare("UPDATE versions SET removed_at = 1 WHERE org = 'open-org' AND version = '1.1.0'").run();
  assert.doesNotMatch((await view("/packages/open-org/net.http")).html, /1\.1\.0/, "a version that was taken down");
  await db.prepare("UPDATE versions SET removed_at = NULL WHERE org = 'open-org'").run();
  assert.match((await view("/orgs/open-org", pat)).html, /<h2 id="members">Members/, "a member still sees everything");
});

/** A square PNG of one grey. */
function png(side, grey = 0) {
  const chunk = (name, body) => {
    const data = Buffer.concat([Buffer.from(name), body]);
    const [head, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    head.writeUInt32BE(body.length);
    sum.writeUInt32BE(crc32(data));
    return Buffer.concat([head, data, sum]);
  };
  const size = Buffer.alloc(13);
  size.writeUInt32BE(side);
  size.writeUInt32BE(side, 4);
  size[8] = 8;
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.alloc(1), Buffer.alloc(side, grey)])));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", size), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

async function sendIcon(cookie, fields, file, origin = SITE) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  if (file) form.set("file", new File([file], "logo.png", { type: "image/png" }));
  const encoded = new Response(form);
  const body = Buffer.from(await encoded.arrayBuffer());
  return call("browser", `${SITE}/icons`, {
    method: "POST",
    body,
    headers: { cookie, "x-test-origin": origin, "content-type": encoded.headers.get("content-type"), "content-length": String(body.length) },
  });
}

test("orgs and packages have pictures, also in the search", async () => {
  const ida = await signIn(9070, "icon-ida");
  await proveLogin("icon-ida", "icon-org");
  await claimHere(ida, "icon-org");
  const token = await tokenFor(ida);
  assert.equal((await publish(token, "icon-org", "net.hub")).status, 201);
  const mirrors = [{ kind: "github-release", repository: "https://gitlab.com/icon-org/x", serves: {} }];
  assert.equal((await publish(token, "icon-org", "net.both", "1.0.0", undefined, undefined, { mirrors })).status, 201);
  // As from before we kept the hosts.
  await db.prepare("UPDATE packages SET hosts = NULL WHERE org = 'icon-org' AND name = 'net.hub'").run();

  const rowOf = ({ html }, name) => html.match(new RegExp(`<tr>(?:(?!</tr>)[^])*>${name}</code>[^]*?</tr>`))?.[0];
  const search = () => view("/packages?q=icon-org");
  const before = await search();
  assert.match(rowOf(before, "@icon-org.net.hub"), /aria-label="GitHub"/);
  assert.match(rowOf(before, "@icon-org.net.both"), /aria-label="GitHub, GitLab"/);
  assert.match(rowOf(before, "@icon-org.net.hub"), /fill="#FF7A1A"/, "the mark of zed for the org");
  assert.match(before.headers.get("content-security-policy"), /img-src 'self';/);
  assert.match(rowOf(await view("/organizations?q=icon-org"), "@icon-org"), /fill="#FF7A1A"/);

  assert.match((await view("/orgs/icon-org", ida)).html, /action="\/icons"/);
  assert.doesNotMatch((await view("/orgs/icon-org")).html, /action="\/icons"/);
  const [logo, icon] = [png(64, 10), png(64, 200)];
  const saved = await sendIcon(ida, { org: "icon-org" }, logo);
  assert.deepEqual([saved.status, saved.headers.get("location")], [303, "/orgs/icon-org"]);
  assert.equal((await sendIcon(ida, { org: "icon-org", name: "net.hub" }, icon)).headers.get("location"), "/packages/icon-org/net.hub");

  const addressOf = (bytes) => `/icons/${createHash("sha256").update(bytes).digest("hex")}`;
  const row = rowOf(await search(), "@icon-org.net.hub");
  assert.ok(row.includes(`src="${addressOf(icon)}"`) && row.includes(`src="${addressOf(logo)}"`), row);
  for (const path of ["/organizations?q=icon-org", "/organizations", "/orgs/icon-org", "/packages/icon-org/net.hub"]) {
    assert.ok((await view(path)).html.includes(addressOf(logo)), path);
  }
  for (const path of ["/", "/orgs"]) assert.match((await view(path, ida)).html, /src="\/icons\//, path);
  assert.match((await view("/orgs/icon-org", ida)).html, /changed the icon of <code>net\.hub<\/code>[^]*changed the logo/);

  const shown = await call("app", `${SITE}${addressOf(logo)}`);
  assert.deepEqual([shown.status, shown.headers.get("content-type"), shown.headers.get("x-content-type-options")], [200, "image/png", "nosniff"]);
  assert.match(shown.headers.get("content-security-policy"), /sandbox/);
  assert.deepEqual(Buffer.from(await shown.arrayBuffer()), logo);

  // Who may not, and what is no picture.
  const eve = await signIn(9071, "icon-eve");
  const held = () => db.prepare("SELECT icon FROM orgs WHERE slug = 'icon-org'").first("icon");
  const was = await held();
  assert.equal((await sendIcon(eve, { org: "icon-org" }, icon)).status, 404);
  assert.equal((await sendIcon(eve, { org: "icon-org", remove: "yes" })).status, 404);
  assert.equal((await sendIcon("", { org: "icon-org" }, icon)).headers.get("location"), "/");
  assert.equal((await sendIcon(ida, { org: "icon-org" }, icon, "https://evil.test")).status, 403);
  await db.prepare("INSERT INTO org_members SELECT 'icon-org', id, 'member' FROM users WHERE login = 'icon-eve'").run();
  assert.equal((await sendIcon(eve, { org: "icon-org" }, icon)).status, 404, "a member is no owner");
  assert.doesNotMatch((await view("/orgs/icon-org", eve)).html, /action="\/icons"/);
  for (const bad of ["<svg/>", png(16), Buffer.alloc(200 * 1024)]) assert.equal((await sendIcon(ida, { org: "icon-org" }, bad)).status, 400);
  assert.equal((await sendIcon(ida, { org: "icon-org" })).status, 400);
  assert.equal((await sendIcon(ida, { org: "icon-org", name: "net.none" }, icon)).status, 404);
  assert.equal(await held(), was);

  // One picture for both, until nobody uses it.
  const count = async () => (await db.prepare("SELECT count(*) AS n FROM icons").first()).n;
  assert.equal((await sendIcon(ida, { org: "icon-org" }, icon)).status, 303);
  assert.equal(await count(), 1, "the old one is gone");
  await db.prepare("INSERT INTO audit_log (at, actor, action, org, subject) SELECT unixepoch(), 'x', 'org.icon', 'icon-org', 'icon-org' FROM json_each(?)").bind(JSON.stringify(Array(50).fill(0))).run();
  assert.match(await (await sendIcon(ida, { org: "icon-org" }, logo)).text(), /very often today/);
  assert.equal((await sendIcon(ida, { org: "icon-org", remove: "yes" })).status, 303);
  assert.equal(await count(), 1, "the package has it still");
  assert.equal((await sendIcon(ida, { org: "icon-org", name: "net.hub", remove: "yes" })).status, 303);
  assert.equal(await count(), 0);
  assert.equal((await call("app", `${SITE}${addressOf(icon)}`)).status, 404);
  assert.match(rowOf(await search(), "@icon-org.net.hub"), /aria-label="GitHub"/);
});

test("a company that got its reserved name has its logo, and nobody else has", async () => {
  const mia = await signIn(9072, "icon-mia");
  await db.batch([
    db.prepare("INSERT INTO orgs (slug, id, collision_key, created_at, verified_by) VALUES ('duo-lingo', 'icon-duo-lingo', 'duo-lingo', 1, 'operator')"),
    db.prepare("INSERT INTO org_members SELECT 'duo-lingo', id, 'owner' FROM users WHERE login = 'icon-mia'"),
  ]);
  assert.equal((await publish(await tokenFor(mia), "duo-lingo", "net.http")).status, 201);
  const search = async () => (await view("/organizations?q=duo-lingo")).html;
  assert.match(await search(), /<img class="logo" src="\/brands\/duolingo\.svg"/);
  await db.prepare("UPDATE orgs SET verified_by = 'github:1 dns:duo-lingo.test' WHERE slug = 'duo-lingo'").run();
  assert.doesNotMatch(await search(), /brands/);
});

test("packages and orgs are found by what they do", async () => {
  const sam = await signIn(9080, "near-sam");
  await proveLogin("near-sam", "near-org");
  await claimHere(sam, "near-org");
  const token = await tokenFor(sam);
  for (const segment of ["sql.pool", "sql.gone"]) assert.equal((await publish(token, "near-org", segment)).status, 201);
  await post("/packages/yank", sam, { org: "near-org", name: "sql.gone", version: "1.0.0", yanked: "yes" });
  const q = (query) => encodeURIComponent(query);
  const near = q("near near-org/sql.gone near-org/sql.pool nobody/x.y");

  const packages = await view(`/packages?q=${near}`);
  assert.match(packages.html, /<h2>Similar to your search<\/h2>[^]*near-org\/sql\.pool/);
  assert.doesNotMatch(packages.html, /sql\.gone<|packages\/nobody|Nothing matches/);
  assert.match((await view(`/packages?by=text&q=${near}`)).html, /Nothing matches/, "without the model");
  assert.match((await view(`/organizations?by=text&q=${near}`)).html, /Nothing matches/);
  const both = await view(`/packages?q=sql.pool`);
  assert.doesNotMatch(both.html, /Similar to your search/);

  const orgs = await view(`/organizations?q=${near}`);
  assert.match(orgs.html, /href="\/orgs\/near-org">[^]*@near-org\.sql\.pool<\/span>/);
  assert.doesNotMatch(orgs.html, /sql\.gone<|orgs\/nobody|open-org/);
  assert.match((await view("/organizations?q=near-o")).html, /href="\/orgs\/near-org"/, "by name");
  assert.match((await view(`/organizations?q=${q("near near-org/sql.gone")}`)).html, /Nothing matches/);
  for (const path of ["/organizations?q=down", "/packages?q=down"]) {
    const { status, html } = await view(path);
    assert.deepEqual([status, /Nothing matches/.test(html)], [200, false], `${path}: nobody knows that`);
    assert.ok(html.includes(`<a href="${path}">Search again</a>`), path);
    assert.match((await view(`${path}&by=text`)).html, /Nothing matches/, "the quick answer is not the whole one anyway");
  }
  for (const path of [`/packages?q=${near}`, `/organizations?q=${near}`, "/packages", "/organizations"]) assert.doesNotMatch((await view(path)).html, /id="partial"/, path);

  const search = async (query) => (await (await call("registry", `${REGISTRY}/v1/search?${query}`)).json()).items.map(({ org, project, name }) => `${org}/${project}.${name}`);
  assert.deepEqual(await search(`q=${near}`), ["near-org/sql.pool"]);
  assert.deepEqual(await search(`q=${near}&offset=1`), [], "only on the first page");
  assert.deepEqual(await search("q=down"), []);

  // D1 refuses long LIKE patterns, and people ask in whole sentences.
  const sentence = q("about a library that parses dates with time zones and formats them, 50% faster_than others");
  assert.deepEqual(await search(`q=${sentence}`), []);
  for (const path of ["/packages", "/organizations"]) assert.equal((await view(`${path}?q=${sentence}`)).status, 200, path);
  assert.deepEqual(await search(`q=${q("ABOUT SQL.POOL")}`), ["near-org/sql.pool"], "in any case");
});

test("the lists go on page by page, and a search shows its best 100", async () => {
  const lia = await signIn(9081, "long-lia");
  await proveLogin("long-lia", "long-org");
  await claimHere(lia, "long-org");
  const token = await tokenFor(lia);
  assert.equal((await publish(token, "long-org", "zz.first")).status, 201);
  await db.batch([
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM n WHERE i < 209)
      INSERT INTO packages (org, name, collision_key, description, created_at, updated_at) SELECT 'long-org', 'zz.p' || i, 'zz.p' || i, 'says zz.first', 1, 4000000000 + i FROM n`),
    db.prepare(`INSERT INTO versions SELECT p.org, p.name, '1.0.0', v.sha256, v.size, v.org_id, v.repo_check, v.repo_id, v.published_by, v.token_id, v.received_at, 0, NULL
      FROM packages p JOIN versions v ON v.org = 'long-org' AND v.name = 'zz.first' WHERE p.org = 'long-org' AND p.name <> 'zz.first'`),
  ]);
  const names = ({ html }) => [...html.matchAll(/<a href="\/packages\/long-org\/([\w.]+)"/g)].map(([, name]) => name);

  const first = await view("/packages");
  assert.deepEqual([names(first).length, names(first)[0]], [50, "zz.p209"], "the newest first");
  const [, next] = first.html.match(/<p id="more"><a href="([^"]+)">/);
  assert.deepEqual([next, names(await view(next))[0]], ["/packages?after=50", "zz.p159"]);

  const found = await view("/packages?q=zz.first");
  assert.deepEqual([names(found).length, names(found)[0]], [50, "zz.first"], "the one with this name first, though it is the oldest");
  assert.doesNotMatch(found.html, /These are the best/);
  const nextOf = ({ html }) => html.match(/<p id="more"><a href="([^"]+)">/)?.[1].replaceAll("&#38;", "&");
  assert.equal(nextOf(found), "/packages?q=zz.first&after=50");
  const rest = await view(nextOf(found));
  assert.deepEqual([names(rest).length, new Set([...names(found), ...names(rest)]).size, nextOf(rest)], [50, 100, undefined], "100 in all, each once");
  assert.match(rest.html, /<div id="end"><p>These are the best 100/);
  assert.deepEqual(names(await view("/packages?q=zz.first&after=100")), names(found), "there is nothing after the best 100");
  assert.equal(names(await view("/packages?q=zz.first&after=70")).length, 30);

  // What is similar comes after everything that matches, and repeats nothing of an earlier page.
  await db.prepare("UPDATE packages SET description = 'near long-org/zz.first long-org/zz.p100' WHERE org = 'long-org' AND name BETWEEN 'zz.p120' AND 'zz.p179'").run();
  const wanted = encodeURIComponent("near long-org/zz.first long-org/zz.p100");
  const [one, two] = [await view(`/packages?q=${wanted}`), await view(`/packages?q=${wanted}&after=50`)];
  assert.doesNotMatch(one.html, /Similar to your search/);
  assert.deepEqual([names(one).length, names(two).length], [50, 12]);
  assert.match(two.html, /<div id="end"><h2>Similar to your search<\/h2>/);

  // When that search does not answer, only the end of the list says so.
  await db.prepare("UPDATE packages SET description = 'down' WHERE org = 'long-org' AND name BETWEEN 'zz.p120' AND 'zz.p179'").run();
  const [begin, end] = [await view("/packages?q=down"), await view("/packages?q=down&after=50")];
  assert.deepEqual([names(begin).length, names(end).length], [50, 10]);
  assert.doesNotMatch(begin.html, /id="partial"/);
  assert.match(end.html, /<div id="end"><p id="partial">/);

  await db.batch(["versions", "packages"].map((table) => db.prepare(`DELETE FROM ${table} WHERE org = 'long-org' AND name <> 'zz.first'`)));
});

test("a search for orgs goes on page by page too, up to 100", async () => {
  await db.batch([
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM n WHERE i < 219)
      INSERT INTO orgs (slug, id, collision_key, created_at) SELECT 'many-' || i, 'many-' || i, 'many-' || i, 1 FROM n`),
    db.prepare("INSERT INTO packages (org, name, collision_key, created_at, updated_at) SELECT slug, 'a', 'a', 1, 1 FROM orgs WHERE slug LIKE 'many-%'"),
    db.prepare(`INSERT INTO versions SELECT p.org, p.name, '1.0.0', v.sha256, v.size, v.org_id, v.repo_check, v.repo_id, v.published_by, v.token_id, v.received_at, 0, NULL
      FROM packages p JOIN versions v ON v.org = 'long-org' AND v.name = 'zz.first' WHERE p.org LIKE 'many-%'`),
  ]);
  const names = ({ html }) => [...html.matchAll(/<tr><td>(?:(?!<\/td>).)*?<a href="\/orgs\/(many-\d+)"/g)].map(([, name]) => name);
  const first = await view("/organizations?q=many-");
  const second = await view("/organizations?q=many-&after=50");
  assert.match(first.html, /<p id="more"><a href="\/organizations\?q=many-&#38;after=50">/);
  assert.deepEqual([names(first).length, names(second).length, new Set([...names(first), ...names(second)]).size], [50, 50, 100]);
  assert.doesNotMatch(second.html, /id="more"/);
  await db.batch(["versions", "packages"].map((table) => db.prepare(`DELETE FROM ${table} WHERE org LIKE 'many-%'`)));
  await db.prepare("DELETE FROM orgs WHERE slug LIKE 'many-%'").run();
});

test("the list follows what people type, and comes back when they clear it", async () => {
  const { html, headers } = await view("/packages?q=xyz");
  const script = [...html.matchAll(/<script>(.*?)<\/script>/gs)][1][1];
  const policy = headers.get("content-security-policy");
  assert.ok(policy.includes(`'sha256-${createHash("sha256").update(script).digest("base64")}'; connect-src 'self';`), "the browser would refuse it");
  assert.doesNotMatch((await view("/mcp")).headers.get("content-security-policy"), /connect-src/, "only where there is a search");

  const on = {};
  const listen = (name, run) => { on[name] = run; };
  const list = (address, has = new Set()) => ({ address, setAttribute: (name) => has.add(name), removeAttribute: (name) => has.delete(name), hasAttribute: (name) => has.has(name), contains: () => false, querySelector: (what) => ((what === "tbody tr" && !address.includes("none")) || (what === "#partial" && address === "/packages?q=down") || (what.startsWith("#more") && address === "/packages?q=long") ? { getAttribute: () => `${address}&after=50` } : null), querySelectorAll: () => [], replaceWith(other) { shown = other.address; } });
  const box = { value: "xyz", defaultValue: "xyz", addEventListener: listen };
  const byId = { "search-status": {}, results: list("/packages?q=xyz"), search: { elements: { q: box }, getAttribute: () => "/packages", addEventListener: listen } };
  const asked = [];
  let shown = "/packages?q=xyz";
  let bar;
  let scroll;
  runInNewContext(script, {
    AbortController, URLSearchParams, addEventListener: listen, clearTimeout,
    setTimeout: (run, ms) => (ms < 1000 ? setTimeout(run, 1) : undefined),
    document: { getElementById: (id) => byId[id] },
    history: { replaceState: (_, __, address) => { bar = address; } },
    fetch: (address) => new Promise((resolve) => asked.push({ address, answer: () => resolve({ ok: true, text: async () => address }) })),
    DOMParser: class { parseFromString(address) { return { getElementById: () => list(address) }; } },
    IntersectionObserver: class { constructor(run) { scroll = () => run([{ isIntersecting: true }]); } observe() {} disconnect() {} },
  });
  const soon = () => new Promise((resolve) => setTimeout(resolve, 20));
  const type = async (value) => { box.value = value; on.input(); await soon(); };

  box.value = "x";
  on.input();
  await type("");
  assert.deepEqual(asked.map(({ address }) => address), ["/packages"], "one request, for the whole list");
  asked[0].answer();
  await soon();
  assert.deepEqual([shown, bar], ["/packages", "/packages"]);

  const answer = async (address) => {
    asked.find((one) => one.address === address).answer();
    await soon();
  };
  await type("old");
  await type("new");
  await answer("/packages?q=new&by=text");
  assert.deepEqual([shown, bar], ["/packages?q=new&by=text", "/packages"], "what matches the text comes first");
  await answer("/packages?q=new");
  await answer("/packages?q=old&by=text");
  await answer("/packages?q=old");
  assert.deepEqual([shown, bar], ["/packages?q=new", "/packages?q=new"], "a late answer changes nothing");

  await type("none");
  await answer("/packages?q=none&by=text");
  assert.equal(shown, "/packages?q=new", "something similar may still come, so not \"Nothing matches\"");
  await type("half");
  await answer("/packages?q=half&by=text");
  await type("");
  assert.deepEqual([shown, asked.length], ["/packages", 9], "the whole list is still there");
  await type("ab");
  assert.equal(asked.at(-1).address, "/packages?q=ab", "two letters have no meaning yet, so one question");
  assert.equal(asked.length, 10);

  // People scroll on in the old list while a search runs. Its next page must not end up in the new results.
  const nextAsked = () => asked.some(({ address }) => address === "/packages?q=long&after=50");
  await type("long");
  await answer("/packages?q=long");
  await type("other");
  scroll();
  assert.equal(nextAsked(), false);
  await answer("/packages?q=other");
  await type("long");
  scroll();
  assert.equal(nextAsked(), true, "after the search it goes on");

  const again = () => asked.filter(({ address }) => address === "/packages?q=down").length;
  await type("down");
  await answer("/packages?q=down");
  assert.deepEqual([shown, again()], ["/packages?q=down", 1]);
  on.submit({ preventDefault() {} });
  assert.equal(again(), 2, "an answer without the meaning is not kept");
});

test("an org has a contact email, which its owner has proved", async () => {
  const oda = await signIn(9100, "reach-oda", { email: "oda@reach.test" });
  await proveLogin("reach-oda", "reach-org");
  assert.match((await view("/orgs", oda)).html, /<select name="contact" required><option selected>oda@reach\.test<\/option>/);
  for (const contact of ["", "stranger@x.test", "no address"]) {
    assert.equal((await post("/orgs", oda, { org: "reach-org", contact })).status, 422, contact);
  }
  assert.equal((await claimHere(oda, "reach-org")).headers.get("location"), "/orgs/reach-org");
  assert.equal((await publish(await tokenFor(oda), "reach-org", "net.http")).status, 201);

  const mail = /<a href="mailto:oda@reach\.test">oda@reach\.test<\/a>/;
  for (const path of ["/orgs/reach-org", "/organizations", "/organizations?q=reach-org"]) assert.match((await view(path)).html, mail, path);

  const save = (fields, cookie = oda) => post("/settings", cookie, { org: "reach-org", email: "oda@reach.test", level: "public", ...fields });
  const link = ["https://discord.gg/abc", "https://reach.slack.com/join", "https://forum.reach.test/?a=1&b=2", "https://discord.gg.evil.test/", ""];
  assert.equal((await save({ link })).headers.get("location"), "/orgs/reach-org#contact");
  const open = (await view("/orgs/reach-org")).html;
  assert.match(open, /href="https:\/\/discord\.gg\/abc">Discord<\/a> · <a [^>]*>Slack<\/a> · <a [^>]*a=1&#38;b=2">forum\.reach\.test<\/a> · <a [^>]*>discord\.gg\.evil\.test<\/a>/);

  for (const bad of ["http://discord.gg/abc", "javascript:alert(1)", "https://user:pw@reach.test/", "https://localhost/", `https://reach.test/${"a".repeat(200)}`, "discord"]) {
    assert.equal((await save({ link: bad })).status, 422, bad);
  }
  assert.equal((await save({ link: [1, 2, 3, 4, 5, 6].map((n) => `https://reach.test/${n}`) })).status, 422, "too many");
  assert.equal((await save({ email: "stranger@x.test" })).status, 422);
  assert.equal((await view("/orgs/reach-org")).html, open, "nothing of that changed it");

  const eve = await signIn(9101, "reach-eve", { email: "eve@reach.test" });
  assert.equal((await save({ email: "eve@reach.test" }, eve)).status, 403);
  assert.equal((await view("/settings?org=reach-org", eve)).status, 403);
  await db.prepare("INSERT INTO org_members (org, user_id, role) SELECT 'reach-org', id, 'admin' FROM users WHERE login = 'reach-eve'").run();
  assert.equal((await save({ email: "eve@reach.test" }, eve)).status, 403, "an admin cannot either");
  await db.prepare("UPDATE org_members SET role = 'owner' WHERE org = 'reach-org'").run();
  assert.match((await view("/settings?org=reach-org", eve)).html, /<option selected>oda@reach\.test<\/option><option>eve@reach\.test/);
  assert.equal((await save({}, eve)).status, 303, "another owner keeps the address that is there");

  await db.prepare("UPDATE sessions SET created_at = created_at - 3600 WHERE user_id = (SELECT id FROM users WHERE login = 'reach-eve')").run();
  assert.match(await (await save({}, eve)).text(), /Sign in again first/);

  // The address goes with the person who has it.
  await db.prepare("DELETE FROM org_members WHERE org = 'reach-org' AND user_id = (SELECT id FROM users WHERE login = 'reach-oda')").run();
  assert.doesNotMatch((await view("/orgs/reach-org")).html, /oda@reach/);
  assert.match((await view("/orgs/reach-org", eve)).html, /has no contact email\. <a href="\/settings\?org=reach-org">Choose one/);
  assert.match((await view("/orgs", eve)).html, /Choose a contact email/);
  const { results: log } = await db.prepare("SELECT subject FROM audit_log WHERE action = 'org.settings' AND org = 'reach-org'").all();
  assert.deepEqual([...new Set(log.map(({ subject }) => subject))], ["public"], "no address is in the log");
});

test("each level of privacy hides what it says, on the website and at the registry", async () => {
  const liv = await signIn(9110, "level-liv", { email: "liv@level.test" });
  await proveLogin("level-liv", "level-org");
  await claimHere(liv, "level-org");
  assert.equal((await publish(await tokenFor(liv), "level-org", "net.http")).status, 201);
  await db.prepare("UPDATE orgs SET icon = 'level-logo' WHERE slug = 'level-org'").run();
  const save = (fields) => post("/settings", liv, { org: "level-org", email: "liv@level.test", link: "https://discord.gg/level", ...fields });
  const near = encodeURIComponent("near level-org/net.http");
  const registry = async (path) => (await (await call("registry", `${REGISTRY}${path}`)).json()).items.some(({ org }) => org === "level-org");

  /** What somebody who is not signed in gets to see. */
  const seen = async (cookie) => {
    const [list, search, meaning, packages, found, similar, org] = (await Promise.all(
      ["/organizations", "/organizations?q=level-org", `/organizations?q=${near}`, "/packages", "/packages?q=level-org", `/packages?q=${near}`, "/orgs/level-org"].map((path) => view(path, cookie)),
    ));
    const has = (...pages) => {
      const each = pages.map(({ html }) => /href="\/(?:orgs|packages)\/level-org/.test(html));
      assert.equal(new Set(each).size, 1, "a list and its search agree");
      return each[0];
    };
    const orgs = has(list, search);
    const inPackages = has(packages, found, similar);
    assert.equal(has(meaning), orgs && inPackages, "what hidden packages do tells nobody about the org");
    assert.equal(await registry("/v1/search?q=level-org"), inPackages);
    assert.equal(await registry(`/v1/search?q=${near}`), inPackages);
    assert.equal(await registry("/v1/packages?q=level-org"), inPackages);
    const row = search.html.match(/<tr>(?:(?!<\/tr>).)*href="\/orgs\/level-org".*?<\/tr>/s)?.[0];
    assert.equal(Boolean(row), orgs);
    const both = (pattern) => {
      if (row) assert.equal(pattern.test(row), pattern.test(org.html), String(pattern));
      return pattern.test(org.html);
    };
    return { orgs, packages: inPackages, page: org.status === 200, listed: /packages\/level-org\/net\.http/.test(org.html), email: both(/liv@level\.test/), links: both(/discord\.gg\/level/) };
  };
  const everything = { orgs: true, packages: true, page: true, listed: true, email: true, links: true };
  const levels = {
    public: everything,
    unlisted: { ...everything, orgs: false, packages: false },
    semi_private: { ...everything, packages: false, listed: false },
    private: { ...everything, email: false, links: false },
    super_private: { orgs: false, packages: false, page: false, listed: false, email: false, links: false },
  };
  for (const [level, expected] of Object.entries(levels)) {
    assert.equal((await save({ level })).status, 303, level);
    assert.deepEqual(await seen(), expected, level);
    assert.equal((await view("/packages/level-org/net.http")).html.includes("/icons/level-logo"), expected.page, `${level}: the logo of an org goes with its page`);
    assert.match((await view("/orgs/level-org", liv)).html, /liv@level\.test[^]*Level: <strong>[^]*net\.http/, "a member still sees everything");
  }

  // Super private: the page is the one for a name that does not exist, and people who know the package still get it.
  assert.equal((await view("/orgs/level-org")).html, (await view("/orgs/no-such-org")).html);
  const one = await view("/packages/level-org/net.http");
  assert.deepEqual([one.status, /href="\/orgs\/level-org"/.test(one.html)], [200, false]);
  assert.equal((await call("registry", `${REGISTRY}/v1/packages/level-org/net.http`)).status, 200);

  // Each box alone.
  await save({ seen: ["find_org", "show_links"] });
  assert.deepEqual(await seen(), { orgs: true, packages: false, page: true, listed: false, email: false, links: true });
  assert.match((await view("/orgs/level-org", liv)).html, /Level: <strong>Your own choice/);
  assert.doesNotMatch((await view("/organizations?q=level-org")).html, /<td>1<\/td>/, "nor how many packages there are");
  await save({ seen: ["find_org", "find_packages", "show_packages", "show_email", "show_links", "nonsense"], signed_in: "yes" });
  assert.deepEqual(await seen(), { ...everything, email: false, links: false });
  assert.match((await view("/orgs/level-org")).html, /Contact: <a href="\/login">Sign in<\/a>/);
  assert.deepEqual(await seen(await signIn(9111, "level-guest")), everything, "only for people who are signed in");
});

/** Somebody with an org and one release. */
async function releaser(id, login, org, version = "1.0.0") {
  const cookie = await signIn(id, login);
  await proveLogin(login, org);
  await claimHere(cookie, org);
  assert.equal((await publish(await tokenFor(cookie), org, "net.http", version)).status, 201);
  return cookie;
}
const inForm = (org, version = "1.0.0") => ({ org, name: "net.http", version });
/** Sends a comment and returns its id. */
async function say(cookie, org, body, more = {}) {
  const sent = await post("/comments", cookie, { ...inForm(org), body, ...more });
  assert.equal(sent.status, 303, body);
  return sent.headers.get("location").split("#c-")[1];
}

test("new releases are in a feed that goes on, as far as their org allows", async () => {
  const fay = await releaser(9200, "feed-fay", "feed-org", "1.0.0+b.1");
  const first = await view("/releases");
  const hrefs = ({ html }) => [...html.matchAll(/<tr><td><a href="(\/releases\/[^"]+)"/g)].map(([, href]) => href);
  assert.equal(hrefs(first)[0], "/releases/feed-org/net.http/1.0.0%2Bb.1", "the newest first");
  assert.equal((await view(hrefs(first)[0])).status, 200);
  assert.match((await view("/packages/feed-org/net.http")).html, /href="\/releases\/feed-org\/net\.http\/1\.0\.0%2Bb\.1">Comments/);

  await db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
    INSERT INTO versions SELECT v.org, v.name, '2.0.' || i, v.sha256, v.size, v.org_id, v.repo_check, v.repo_id, v.published_by, v.token_id, v.received_at, 0, NULL
    FROM n, versions v WHERE v.org = 'feed-org'`).run();
  const [one, two] = [await view("/releases")].concat(await view((await view("/releases")).html.match(/<p id="more"><a href="([^"]+)">/)[1]));
  assert.deepEqual([hrefs(one).length, hrefs(one)[0], hrefs(two)[0]], [50, "/releases/feed-org/net.http/2.0.60", "/releases/feed-org/net.http/2.0.10"]);
  assert.ok(one.headers.get("content-security-policy").includes("connect-src 'self'"));
  await db.prepare("DELETE FROM versions WHERE org = 'feed-org' AND version LIKE '2.0.%'").run();

  const save = (level) => post("/settings", fay, { org: "feed-org", email: "other-9200@x.test", level });
  for (const [level, listed] of [["private", true], ["unlisted", false], ["semi_private", false], ["super_private", false], ["public", true]]) {
    assert.equal((await save(level)).status, 303);
    assert.equal(hrefs(await view("/releases")).some((href) => href.includes("feed-org")), listed, level);
  }
  await post("/packages/yank", fay, { ...inForm("feed-org", "1.0.0+b.1"), yanked: "yes" });
  assert.doesNotMatch((await view("/releases")).html, /feed-org/);
  for (const path of ["feed-org/net.http/1.0.0%2Bb.1", "feed-org/net.http/9.9.9", "feed-org/net.http/%zz", "nobody/net.http/1.0.0"]) {
    assert.equal((await view(`/releases/${path}`)).status, 404, path);
  }
});

test("people ask about a release and answer, two levels deep", async () => {
  const own = await releaser(9210, "talk-own", "talk-org");
  const ask = await signIn(9211, "talk-ask");
  const path = "/releases/talk-org/net.http/1.0.0";
  const name = async (login) => (await db.prepare("SELECT username FROM users WHERE login = ?").bind(login).first()).username;
  assert.match((await view(path)).html, /None yet[^]*<a href="\/login">Sign in<\/a> to ask/);

  const bad = '<script>alert(1)</script> & "x"\u202Eflipped';
  const question = await say(ask, "talk-org", bad);
  const reply = await say(own, "talk-org", "It does", { to: question, as_member: "yes" });
  const again = await say(ask, "talk-org", "Thank you", { to: reply });
  const deeper = await post("/comments", own, { ...inForm("talk-org"), body: "too deep", to: again });
  assert.deepEqual([deeper.status, /Nobody can answer this one/.test(await deeper.text())], [422, true]);

  const { html } = await view(path, own);
  assert.ok(html.includes("&#60;script&#62;alert(1)&#60;/script&#62; &#38; &#34;x&#34;flipped"), "plain text, and in its own direction");
  const at = [question, reply, again].map((id) => html.indexOf(`<article id="c-${id}"`));
  assert.ok(at.every((place, index) => place > (at[index - 1] ?? 0)));
  assert.equal(html.slice(at[2]).match(/<\/article><\/article><\/article>/)?.length, 1, "each is inside the one it answers");
  assert.equal(html.match(/<summary>Reply/g).length, 2, "the last one takes no reply");
  assert.match(html.slice(at[1], at[2]), new RegExp(`${await name("talk-own")}</strong></span>\\s*<strong class="note">@talk-org`));
  assert.match((await view("/releases")).html, /talk-org\/net\.http\/1\.0\.0">.*?<\/td><td>[^<]+<\/td><td>3<\/td>/s);
  assert.match((await view("/orgs/talk-org", own)).html, /New questions and comments[^]*Thank you/);
  assert.doesNotMatch((await view("/orgs/talk-org", ask)).html, /New questions and comments/);

  // Refused, and nothing is stored.
  const other = await releaser(9212, "talk-two", "talk-two-org");
  for (const [fields, status, cookie = ask] of [
    [{ body: " \u200b\n" }, 422], [{ body: "x".repeat(2001) }, 422], [{ body: "x", to: "nothing" }, 404], [{ body: "x", as_member: "yes" }, 403],
    [{ body: "x", version: "9.9.9" }, 404], [{ body: "x", org: "../x" }, 404], [{ body: "x", org: "talk-two-org", to: question }, 404, other],
  ]) assert.equal((await post("/comments", cookie, { ...inForm("talk-org"), ...fields })).status, status, JSON.stringify(fields).slice(0, 80));
  assert.equal((await db.prepare("SELECT count(*) AS n FROM release_comments WHERE org LIKE 'talk-%'").first()).n, 3);
  await say(ask, "talk-org", "\u{1F600}".repeat(2000));

  // Who may remove what.
  const remove = async (cookie, id) => (await post("/comments/remove", cookie, { id })).status;
  assert.equal(await remove(other, question), 404, "a stranger");
  assert.equal(await remove(ask, reply), 404, "somebody else's");
  assert.equal(await remove(own, question), 303, "an owner of the org");
  const after = (await view(path)).html;
  assert.match(after, /This comment was removed[^]*It does[^]*Thank you/, "the answers stay");
  assert.doesNotMatch(after, /alert\(1\)/);
  assert.equal((await db.prepare("SELECT body FROM release_comments WHERE id = ?").bind(question).first()).body, "");
  assert.deepEqual([await remove(ask, again), await remove(own, reply)], [303, 303]);
  assert.doesNotMatch((await view(path)).html, /This comment was removed|It does/, "nothing is left of it without answers");
  assert.match((await view("/orgs/talk-org", own)).html, /removed a comment on <code>net\.http@1\.0\.0/);
  const { n } = await db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'comment.remove' AND org = 'talk-org'").first();
  assert.equal(n, 1, "only what was taken from somebody else is in the log");
  const boss = await operator();
  const rude = await say(other, "talk-org", "something rude");
  assert.match((await view(path, boss)).html, new RegExp(`name="id" value="${rude}"`), "the button is there");
  assert.equal(await remove(boss, rude), 303, "an operator, in any org");
});

test("an org switches comments off, and nobody writes too many", async () => {
  const own = await releaser(9220, "quiet-own", "quiet-org");
  const pal = await signIn(9221, "quiet-pal");
  const path = "/releases/quiet-org/net.http/1.0.0";
  await say(pal, "quiet-org", "hello there");
  const save = (fields) => post("/settings", own, { org: "quiet-org", email: "other-9220@x.test", ...fields });
  await save({ seen: ["find_org", "find_packages", "show_packages", "show_email", "show_links"] });
  for (const cookie of [undefined, pal, own]) {
    const { html } = await view(path, cookie);
    assert.match(html, /switched them off/);
    assert.doesNotMatch(html, /hello there|<textarea/);
  }
  assert.equal((await post("/comments", pal, { ...inForm("quiet-org"), body: "x" })).status, 403);
  assert.match((await view("/releases")).html, /quiet-org\/net\.http\/1\.0\.0">.*?<\/td><td>[^<]+<\/td><td><\/td>/s, "nor how many there are");
  await save({ level: "public" });
  assert.match((await view(path)).html, /hello there/);

  await Promise.all(Array.from({ length: 12 }, (_, n) => post("/comments", pal, { ...inForm("quiet-org"), body: `more ${n}` })));
  const mine = () => db.prepare("SELECT count(*) AS n FROM release_comments WHERE org = 'quiet-org'").first();
  assert.equal((await mine()).n, 10, "also when they come at the same time");
  assert.equal((await post("/comments", pal, { ...inForm("quiet-org"), body: "x" })).status, 429);
  await db.prepare("UPDATE release_comments SET created_at = created_at - 3600 WHERE org = 'quiet-org'").run();
  await say(pal, "quiet-org", "an hour later");

  await db.prepare("UPDATE users SET username = NULL WHERE login = 'quiet-own'").run();
  assert.match((await view(path, own)).html, /Pick a username/);
  assert.equal((await post("/comments", own, { ...inForm("quiet-org"), body: "x" })).status, 409);
  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'quiet-pal'").run();
  assert.doesNotMatch((await view(path)).html, /hello there/, "a disabled account says nothing");
  await db.prepare("UPDATE users SET disabled_at = NULL WHERE login = 'quiet-pal'").run();
});

test("a version is scanned when it is published, and only members see where a secret is", async () => {
  const kim = await signIn(9070, "scan-kim");
  await proveLogin("scan-kim", "scan-org");
  await claimHere(kim, "scan-org");
  const token = await tokenFor(kim);
  const leak = `zpkg_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
  const refused = await publish(token, "scan-org", "net.leak", "1.0.0", `key = ${leak}`);
  const answer = await refused.json();
  assert.deepEqual([refused.status, answer.error], [422, "secret_in_package"]);
  assert.match(answer.detail, /^file\.txt, line 1 has a token/);
  assert.ok(!JSON.stringify(answer).includes(leak));
  assert.equal((await call("registry", `${REGISTRY}/v1/packages/scan-org/net.leak`)).status, 404, "nothing was stored");

  const key = `-----BEGIN ${"PRIVATE"} KEY-----\n${Buffer.from(crypto.getRandomValues(new Uint8Array(96))).toString("base64")}`;
  assert.equal((await publish(token, "scan-org", "net.http", "1.0.0", key)).status, 201);
  const open = await view("/packages/scan-org/net.http");
  assert.match(open.html, /<h2>Security scan<\/h2>[^]*a private key/);
  assert.doesNotMatch(open.html, /file\.txt/);
  assert.match((await view("/packages/scan-org/net.http", kim)).html, /a private key[^]*<code>file\.txt<\/code>, line 1/);
  assert.equal((await publish(token, "scan-org", "net.http", "1.0.1")).status, 201);
  assert.match((await view("/packages/scan-org/net.http")).html, /Nothing was found/);
  await db.prepare("DELETE FROM version_scans WHERE org = 'scan-org'").run();
  assert.match((await view("/packages/scan-org/net.http")).html, /has not been scanned yet/);
});

test("anybody can look at the files of a small package", async () => {
  const pia = await signIn(9060, "files-pia");
  await proveLogin("files-pia", "files-org");
  await claimHere(pia, "files-org");
  const token = await tokenFor(pia);
  const code = '<script>alert(1)</script> "a" & b\n\u202Eflipped\u200B';
  const many = tarGz(
    tarEntry("pkg/src/lib.atto", code),
    tarEntry("pkg/<img src=x>.txt", "x"),
    tarEntry("pkg/logo.png", Buffer.from([0x89, 0x50, 0, 1])),
    tarEntry("pkg/latin.txt", Buffer.from([0xe9, 0x41])),
    tarEntry("pkg/long.txt", "a".repeat(256 * 1024 + 1)),
  );
  const versions = {
    "1.0.0": many,
    "1.0.1": tarGz(tarEntry("pkg/zeros.txt", "0".repeat(5 * 1024 * 1024 + 1))),
    "1.0.2": tarGz(tarEntry("pkg/noise.bin", randomBytes(1024 * 1024 + 1))),
  };
  for (const [version, bytes] of Object.entries(versions)) assert.equal((await publish(token, "files-org", "net.http", version, bytes)).status, 201, version);

  const base = "/packages/files-org/net.http";
  const href = `${base}/files?version=1.0.0`;
  const files = (query) => view(`${base}/files?${new URLSearchParams(query)}`);
  const file = (path) => files({ version: "1.0.0", path });
  for (const cookie of [undefined, pia]) assert.ok((await view(base, cookie)).html.includes(`<a href="${href}">Files</a>`), "linked for everybody");

  const list = await files({ version: "1.0.0" });
  assert.equal(list.status, 200);
  assert.ok(list.html.includes(`<a href="${href}&#38;path=src%2Flib.atto"><code>src/lib.atto</code></a>`));
  assert.doesNotMatch(list.html, /<img|pkg\//);

  const shown = await file("src/lib.atto");
  assert.ok(shown.html.includes("<pre><code>&#60;script&#62;alert(1)&#60;/script&#62; &#34;a&#34; &#38; b\n<mark>U+202E</mark>flipped<mark>U+200B</mark></code></pre>"));
  assert.match(shown.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(shown.headers.get("content-type"), /^text\/html/);
  for (const path of ["logo.png", "latin.txt", "long.txt"]) assert.match((await file(path)).html, /not text, or it is too long/, path);

  assert.match((await files({ version: "1.0.1" })).html, /cannot be shown here/, "small, and large when unpacked");
  assert.match((await files({ version: "1.0.2" })).html, /up to 1 MB/);
  for (const query of [{}, { version: "9.9.9" }, { version: "1.0.0", path: "" }, { version: "1.0.0", path: "../src/lib.atto" }, { version: "1.0.0", path: "src" }, { version: "1".repeat(200) }]) {
    assert.equal((await files(query)).status, 404, JSON.stringify(query));
  }
  for (const path of [`${base}/file`, `${base}/files/x`, "/packages/files-org/net.no/files?version=1.0.0", "/packages/npm/lodash/files?version=1.0.0"]) {
    assert.equal((await view(path)).status, 404, path);
  }

  await post("/packages/yank", pia, { org: "files-org", name: "net.http", version: "1.0.0", yanked: "yes" });
  for (const cookie of [undefined, pia]) assert.equal((await view(href, cookie)).status, 404, "withdrawn");
  assert.ok(!(await view(base, pia)).html.includes(href));
  await post("/packages/yank", pia, { org: "files-org", name: "net.http", version: "1.0.0", yanked: "no" });
  await db.prepare("UPDATE versions SET removed_at = 1 WHERE org = 'files-org' AND version = '1.0.0'").run();
  assert.equal((await view(href)).status, 404, "taken down");
});

test("one address cannot open the public pages without end", async () => {
  const open = async (path) =>
    (await call("app", `${SITE}${path}`, { headers: { "cf-connecting-ip": "2001:db8:9:9::1" } })).status;
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 10_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
  for (let count = 1; count <= 60; count += 1) assert.equal(await open("/orgs/no-such-org"), 404);
  for (const path of ["/orgs/open-org", "/packages/open-org/net.http", "/packages/open-org/net.http/files?version=1.0.0"]) assert.equal(await open(path), 429, path);
  // A search asks while people type, so the lists have a budget of their own.
  const lists = await Promise.all(Array.from({ length: 60 }, (_, count) => open(count % 2 ? "/packages" : "/organizations")));
  assert.ok(lists.every((status) => status === 200));
  for (const path of ["/packages", "/organizations"]) assert.equal(await open(path), 429, path);
});

test("the older address only leads to the website", async () => {
  for (const [path, location] of [
    ["/", `${SITE}/`],
    ["/tokens?next=https://evil.test", `${SITE}/`],
    ["/callback?code=a%0d%0ab&state=x", `${SITE}/`],
    ["/callback?code=abc&state=//evil.test", `${SITE}/`],
    ["/callback?code=abc&state=x-_1", `${SITE}/callback?code=abc&state=x-_1`],
    ["/callback?code=4%2Fa%26state%3Dy&state=x", `${SITE}/callback?code=4%2Fa%26state%3Dy&state=x`],
  ]) {
    const response = await call("accounts", `${AUTH}${path}`);
    assert.deepEqual([response.status, response.headers.get("location")], [303, location], path);
  }
});

test("the registry's own addresses do not reach what the website uses", async () => {
  for (const path of ["/yank", "/claim", "/publish"]) {
    const response = await call("registry", `${REGISTRY}${path}`, {
      method: "POST",
      body: JSON.stringify({ userId: "x", org: "site-acme", name: "net.http", version: "1.0.0", yanked: true }),
    });
    assert.equal(response.status, 404, path);
  }
});

test("secrets are stored only as hashes", async () => {
  const token = await tokenFor(await signIn(8, "gil"));
  const rows = JSON.stringify([
    (await db.prepare("SELECT * FROM tokens").all()).results,
    (await db.prepare("SELECT * FROM sessions").all()).results,
  ]);
  assert.ok(!rows.includes(token) && !rows.includes(token.slice(5)));
});

test("publishing needs a repository that names the org, and says how to add it", async () => {
  const token = await tokenFor(await signIn(9, "hal"));
  await claim(token, "hal-co");
  const from = (repo, name) => publish(token, "hal-co", name, "1.0.0", name, repo);
  const refused = await from("https://github.com/popular/tool", "p.a");
  const { error, detail } = await refused.json();
  assert.deepEqual([refused.status, error], [403, "repository_not_verified"]);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM packages WHERE org = 'hal-co'").first()).n, 0);
  assert.deepEqual(await status(from("https://GITHUB.com/popular/tool", "p.a")), [400, "invalid_repository_url"]);

  controlFiles.set("/hal/.github", detail.match(/zpkg-verify=[0-9a-f-]{36}/)[0]);
  assert.equal((await from("https://github.com/hal/any", "p.a")).status, 201);
  const version = await (await call("registry", `${REGISTRY}/v1/packages/hal-co/p.a/versions/1.0.0`)).json();
  assert.equal(version.published_at, "2001-01-01T00:00:00Z", "a signature covers the publisher's time");
  assert.ok(Date.now() - Date.parse(version.registry_received_at) < 60_000, "our clock says how old it is");
  assert.deepEqual(await status(from(null, "p.b")), [400, "invalid_repository_url"]);
  assert.deepEqual(version.checks, { repository: "proven", vcs_tag: "unchecked" });
  assert.equal((await from("https://codeberg.org/hal/any", "p.c")).status, 201);
  const other = await (await call("registry", `${REGISTRY}/v1/packages/hal-co/p.c`)).json();
  assert.deepEqual(other.checks, { repository: "unchecked_host" });
  for (const repo of ["javascript:alert(1)", "http://gitlab.com/hal/any", "https://localhost/hal"]) {
    assert.deepEqual(await status(from(repo, "p.d")), [400, "invalid_repository_url"], repo);
    assert.deepEqual(await status(publish(OPERATOR, "legacy-co", "d", "1.0.0", "d", repo)), [400, "invalid_repository_url"], repo);
  }
  const mirrored = (mirrors) => publish(token, "hal-co", "p.e", "1.0.0", "e", "https://github.com/hal/any", { mirrors });
  assert.deepEqual(await status(mirrored([{ url: "javascript:alert(1)" }])), [422, "invalid_publish_meta"]);
  assert.deepEqual(await status(mirrored([{ alternate_urls: ["file:///etc/passwd"] }])), [422, "invalid_publish_meta"]);
  const rows = await db.prepare(
    `SELECT v.name, v.repo_check, v.repo_id, v.org_id = o.id AS org, v.token_id = t.id AS token
     FROM versions v JOIN orgs o ON o.slug = v.org JOIN tokens t ON t.user_id = v.published_by
     WHERE v.org = 'hal-co' ORDER BY v.name`,
  ).all();
  assert.deepEqual(rows.results, [
    { name: "p.a", repo_check: "proven", repo_id: 77, org: 1, token: 1 },
    { name: "p.c", repo_check: "unchecked_host", repo_id: null, org: 1, token: 1 },
  ]);
});

test("one address cannot search without end", async () => {
  const search = (address) =>
    call("registry", `${REGISTRY}/v1/search?q=x`, { headers: { "cf-connecting-ip": address } }).then((response) => response.status);
  // The count starts again every full minute, and must not do so in between.
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 10_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
  const answers = [];
  for (let host = 1; host <= 61; host += 1) answers.push(await search(`2001:db8:1:2::${host.toString(16)}`));
  assert.equal(answers.at(-1), 429, "the whole /64 shares one budget");
  assert.equal(answers[0], 200);
  const changes = await call("registry", `${REGISTRY}/v1/changes`, { headers: { "cf-connecting-ip": "2001:db8:1:2::1" } });
  assert.equal(changes.status, 429);
  assert.equal(await search("2001:db8:1:3::1"), 200);
});

test("installs keep working when the database is gone", async () => {
  await publish(OPERATOR, "legacy-co", "offline");
  await db.prepare("ALTER TABLE tokens RENAME TO tokens_gone").run();
  try {
    assert.equal((await call("registry", `${REGISTRY}/v1/packages/legacy-co/offline/versions/1.0.0`)).status, 200);
    assert.deepEqual(await status(publish("zpkg_anything", "legacy-co", "x")), [503, "registry_unavailable"]);
  } finally {
    await db.prepare("ALTER TABLE tokens_gone RENAME TO tokens").run();
  }
});

test("an upload is not stored when the org changes hands meanwhile", async () => {
  const token = await tokenFor(await signIn(870, "slow-sam"));
  assert.equal((await claim(token, "slow-sam")).status, 201);
  assert.equal((await publish(token, "slow-sam", "net.http")).status, 201);
  duringUpload = () => db.prepare("UPDATE orgs SET id = 'next-holder' WHERE slug = 'slow-sam'").run();
  assert.deepEqual(await status(publish(token, "slow-sam", "net.http", "1.0.1")), [403, "not_an_org_member"]);
  assert.equal((await call("registry", `${REGISTRY}/v1/packages/slow-sam/net.http/versions/1.0.1`)).status, 404);
  assert.equal((await publish(token, "slow-sam", "net.http", "1.0.2")).status, 201, "the next upload uses the new id");
});

test("an org is handed to another person on the website", async () => {
  const get = async (path, cookie) => (await call("app", `${SITE}${path}`, { headers: { cookie } })).text();
  const age = (login) =>
    db.prepare("UPDATE sessions SET created_at = created_at - 601 WHERE user_id = (SELECT id FROM users WHERE login = ?)").bind(login).run();
  const seller = await signIn(880, "seller");
  assert.equal((await claim(await tokenFor(seller), "seller")).status, 201);
  assert.equal((await publish(await tokenFor(seller), "seller", "net.http")).status, 201);
  assert.match(await get("/orgs/seller", seller), /transfers\/new\?org=seller/);
  // The other person has an account already, because its username names it.
  await signIn(881, "buyer");

  const text = async (path, cookie, fields) => {
    const response = await post(path, cookie, fields);
    return [response.status, response.headers.get("location") ?? (await response.text())];
  };
  assert.match((await text("/transfers/check", seller, { org: "seller", username: "no-such-name" }))[1], /Nobody was found/);
  const stranger = await signIn(883, "stranger");
  assert.equal((await text("/transfers/check", stranger, { org: "seller", username: "@Buyer" }))[0], 403);
  assert.equal((await text("/transfers", stranger, { org: "seller", username: "buyer" }))[0], 409);
  const [, checked] = await text("/transfers/check", seller, { org: "seller", username: "@Buyer" });
  assert.match(checked, /<svg class="avatar"[^]*<strong>buyer<[^]*name="username" value="buyer"/);
  assert.match(checked, /net\.http/);
  await age("seller");
  assert.equal((await text("/transfers", seller, { org: "seller", username: "buyer" }))[0], 403, "an old session is not enough");

  const again = await signIn(880, "seller");
  const [started, path] = await text("/transfers", again, { org: "seller", username: "buyer" });
  assert.equal(started, 303);
  assert.match(path, /^\/transfers\/[0-9a-f-]{36}$/);
  const id = path.split("/").at(-1);
  assert.match(await get("/", again), /is offered to/);
  assert.match(await get(path, stranger), /meant for somebody else/);

  // The buyer proves the name after the account at GitHub moved to them.
  const buyer = await signIn(881, "buyer", { to: "transfers" });
  await tokenFor(buyer, { name: "buyer <laptop>" });
  assert.match(await get("/", buyer), /seller wants to hand/);
  assert.doesNotMatch(await get(path, buyer), /action="\/transfers\/approve"/);
  assert.match((await text("/transfers/approve", buyer, { id }))[1], /First show that the name is yours/);
  await proveLogin("buyer", "seller");
  const offer = await get(path, buyer);
  assert.match(offer, /action="\/transfers\/approve"/);
  assert.match(offer, /buyer &#60;laptop&#62;/);
  await age("buyer");
  assert.equal((await text("/transfers/approve", buyer, { id }))[0], 403);
  await db.prepare("UPDATE sessions SET created_at = created_at + 601 WHERE user_id = (SELECT id FROM users WHERE login = 'buyer')").run();
  assert.equal((await text("/transfers/approve", buyer, { id }))[0], 303);

  const schedule = async () =>
    assert.equal((await (await mf.getWorker("accounts")).scheduled({ scheduledTime: new Date(), cron: "41 * * * *" })).outcome, "ok");
  await schedule();
  assert.match(await get("/orgs/seller", again), /Hand this organization/, "still the seller's");
  await db.prepare("UPDATE org_transfers SET finish_at = unixepoch() WHERE id = ?").bind(id).run();

  // It is due, but somebody is publishing. And while it changes hands, nobody publishes.
  const locks = await mf.getDurableObjectNamespace("ORG_LOCK", "registry");
  const lock = (action, kind) =>
    locks.get(locks.idFromName("seller")).fetch("https://org-lock/", { method: "POST", body: JSON.stringify({ action, kind, id: "test" }) });
  await lock("acquire", "shared");
  const token = await tokenFor(again);
  assert.equal((await publish(token, "seller", "net.http", "1.0.5")).status, 201, "publishes do not wait for each other");
  await schedule();
  assert.match(await get("/orgs/seller", again), /Hand this organization/, "not in the middle of a publish");
  await lock("release", "shared");
  await lock("acquire", "exclusive");
  const [busy, yank] = await Promise.all([
    publish(token, "seller", "net.http", "1.0.6"),
    call("registry", `${REGISTRY}/v1/packages/seller/net.http/versions/1.0.0/yank`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: '{"yanked":true}' }),
  ]);
  assert.deepEqual(await status(busy), [503, "org_busy"]);
  assert.deepEqual(await status(yank), [503, "org_busy"]);
  assert.equal(await db.prepare("SELECT 1 FROM versions WHERE org = 'seller' AND version = '1.0.6'").first(), null);
  await lock("release", "exclusive");
  await schedule();
  assert.doesNotMatch(await get("/orgs/seller", again), /<h2>Members|zpkg-verify/, "the seller sees what anybody sees");
  assert.match(await get("/orgs/seller", buyer), /took over the organization/);
  assert.match(await get("/", again), /went from seller to/, "the old owner is told");
  assert.deepEqual(await status(publish(await tokenFor(again), "seller", "net.http", "1.0.1")), [403, "not_an_org_member"]);
  assert.equal((await publish(await tokenFor(buyer), "seller", "net.http", "1.0.1")).status, 201);
  const ownerOf = async (version) =>
    (await (await call("registry", `${REGISTRY}/v1/packages/seller/net.http/versions/${version}`)).json()).owner_id;
  const row = await db.prepare("SELECT org_id, new_org_id FROM org_transfers WHERE id = ?").bind(id).first();
  assert.deepEqual([await ownerOf("1.0.0"), await ownerOf("1.0.1")], [row.org_id, row.new_org_id], "each version says who published it");
});

test("either person can stop a transfer from an old session", async () => {
  const owner = await signIn(890, "keeper");
  assert.equal((await claim(await tokenFor(owner), "keeper")).status, 201);
  const taker = await signIn(891, "taker");
  const { headers } = await post("/transfers", owner, { org: "keeper", username: "taker" });
  const id = headers.get("location").split("/").at(-1);
  const page = async () => (await call("app", `${SITE}/transfers/${id}`, { headers: { cookie: taker } })).text();
  assert.doesNotMatch(await page(), /can no longer hand/);
  await db.prepare("UPDATE org_members SET role = 'admin' WHERE org = 'keeper'").run();
  assert.match(await page(), /can no longer hand/);
  await db.prepare("UPDATE org_members SET role = 'owner' WHERE org = 'keeper'").run();
  await db.prepare("UPDATE sessions SET created_at = 1").run();
  assert.equal((await post("/transfers/end", taker, { id })).status, 303);
  assert.equal((await post("/transfers/end", owner, { id })).status, 409);
  assert.match(await (await call("app", `${SITE}/transfers`, { headers: { cookie: owner } })).text(), /the other person declined/);
});

test("a package moves to another name on the website", async () => {
  const mover = await signIn(910, "mover");
  const other = await signIn(911, "other-mover");
  const [token, otherToken] = [await tokenFor(mover), await tokenFor(other)];
  for (const [who, org] of [[token, "mover"], [otherToken, "other-mover"]]) assert.equal((await claim(who, org)).status, 201);
  for (const name of ["net.http", "net.two"]) assert.equal((await publish(token, "mover", name)).status, 201);
  const get = async (path, cookie = "") => (await call("app", `${SITE}${path}`, { headers: { cookie } })).text();
  const send = async (path, cookie, fields) => {
    const response = await post(path, cookie, fields);
    return [response.status, response.headers.get("location") ?? (await response.text())];
  };
  const listing = async (org, name) => (await call("registry", `${REGISTRY}/v1/packages/${org}/${name}`)).json();

  // In one org, at once.
  assert.match(await get("/packages/mover/net.http", mover), /\/moves\/new\?org=mover&#38;name=net\.http/);
  assert.match(await get("/moves/new?org=mover&name=net.http", mover), /action="\/moves"/);
  const fields = { org: "mover", name: "net.http", to: " @mover.net.web " };
  assert.equal((await send("/moves", other, fields))[0], 403);
  assert.match((await send("/moves", mover, { ...fields, to: "net web" }))[1], /whole new name/);
  assert.equal((await listing("mover", "net.http")).moved_to, undefined);
  const [status1, path1] = await send("/moves", mover, fields);
  assert.equal(status1, 303, path1);
  assert.match(await get(path1, mover), /moved to <code>@mover\.net\.web/);
  assert.equal((await listing("mover", "net.http")).moved_to, undefined, "nothing can be installed there yet");
  assert.match(await get("/packages/mover/net.http"), /has moved to <code>@mover\.net\.web<\/code>\. The first version there is not out yet/);
  const late = await publish(token, "mover", "net.http", "1.0.1");
  assert.equal(late.status, 409);
  const refusal = await late.json();
  assert.deepEqual([refusal.error, refusal.detail], ["package_moved", "@mover.net.http has moved to @mover.net.web. Publish new versions under that name"]);
  assert.deepEqual(await status(publish(token, "mover", "net.http")), [409, "version_already_published"]);
  assert.equal((await call("registry", `${REGISTRY}/v1/packages/mover/net.http/versions/1.0.0`)).status, 200, "it still installs");
  const yank = await call("registry", `${REGISTRY}/v1/packages/mover/net.http/versions/1.0.0/yank`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: '{"yanked":false}' });
  assert.equal(yank.status, 200, "an old version can still be withdrawn or restored");
  assert.equal((await publish(token, "mover", "net.web", "1.0.1")).status, 201);
  const moved = await listing("mover", "net.http");
  assert.deepEqual([moved.moved_to, moved.versions], ["@mover.net.web", ["1.0.0"]]);
  assert.match(await get("/packages/mover/net.http"), /has moved to <a href="\/packages\/mover\/net\.web"/);

  // Without the database, the listing only says nothing about the move.
  await db.prepare("ALTER TABLE packages RENAME COLUMN moved_to_org TO gone").run();
  try {
    const without = await listing("mover", "net.http");
    assert.deepEqual([without.versions, without.moved_to], [["1.0.0"], undefined]);
  } finally {
    await db.prepare("ALTER TABLE packages RENAME COLUMN gone TO moved_to_org").run();
  }

  assert.equal((await send("/moves/reopen", other, { org: "mover", name: "net.http" }))[0], 403);
  assert.equal((await send("/moves/reopen", mover, { org: "mover", name: "net.http" }))[0], 303);
  // It moves during an upload.
  duringUpload = () => db.prepare("UPDATE packages SET moved_to_org = 'mover', moved_to_name = 'net.web' WHERE org = 'mover' AND name = 'net.http'").run();
  assert.deepEqual(await status(publish(token, "mover", "net.http", "1.0.2")), [409, "package_moved"]);
  assert.equal((await call("registry", `${REGISTRY}/v1/packages/mover/net.http/versions/1.0.2`)).status, 404);

  // To somebody else's org.
  const [, path] = await send("/moves", mover, { org: "mover", name: "net.two", to: "@other-mover.net.two" });
  const id = path.split("/").at(-1);
  assert.match(await get("/", other), /wants to move <code>@mover\.net\.two/);
  assert.match(await get(path, other), /action="\/moves\/approve"/);
  assert.doesNotMatch(await get(path, mover), /action="\/moves\/approve"/);
  await db.prepare("UPDATE sessions SET created_at = created_at - 601").run();
  assert.equal((await send("/moves/approve", other, { id }))[0], 403, "an old session is not enough");
  assert.equal((await send("/moves", mover, fields))[0], 403);
  await db.prepare("UPDATE sessions SET created_at = created_at + 601").run();
  assert.equal((await send("/moves/approve", other, { id }))[0], 303);
  assert.match(await get("/packages/mover/net.two", mover), /about to move/);
  assert.match(await get("/", mover), /moves to/);
  await db.prepare("UPDATE package_moves SET finish_at = unixepoch() WHERE id = ?").bind(id).run();

  const locks = await mf.getDurableObjectNamespace("ORG_LOCK", "registry");
  const lock = (action) =>
    locks.get(locks.idFromName("mover")).fetch("https://org-lock/", { method: "POST", body: JSON.stringify({ action, kind: "shared", id: "test" }) });
  const schedule = async () =>
    assert.equal((await (await mf.getWorker("accounts")).scheduled({ scheduledTime: new Date(), cron: "41 * * * *" })).outcome, "ok");
  await lock("acquire");
  await schedule();
  const isMoved = async () => (await get("/packages/mover/net.two")).includes("has moved to");
  assert.equal(await isMoved(), false, "not in the middle of a publish");
  await lock("release");
  await schedule();
  assert.equal(await isMoved(), true);
  assert.match(await get("/orgs/other-mover", other), /took over <code>net\.two from mover\/net\.two/);
  assert.equal((await publish(otherToken, "other-mover", "net.two", "2.0.0")).status, 201);
  assert.equal((await listing("mover", "net.two")).moved_to, "@other-mover.net.two");
  assert.deepEqual(await status(publish(token, "other-mover", "net.two", "2.0.1")), [403, "not_an_org_member"]);
});

test("without the switch there are no transfers", async () => {
  const cookie = await signIn(895, "early");
  assert.equal((await claim(await tokenFor(cookie), "early")).status, 201);
  const get = (path) => call("accounts-as-deployed", `${SITE}${path}`, { headers: { cookie } });
  assert.equal((await get("/transfers")).status, 404);
  assert.equal((await get("/transfers/new?org=early")).status, 404);
  const org = await get("/orgs/early");
  assert.equal(org.status, 200);
  assert.doesNotMatch(await org.text(), /transfers/);
  assert.equal((await (await mf.getWorker("accounts-as-deployed")).scheduled({ cron: "41 * * * *" })).outcome, "ok");
});
