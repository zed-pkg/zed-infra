import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { handleMirror, isMirrorFile, parseMirrorPath } from "./native-mirror.js";

const HERE = "https://registry.zpkg.net/v1/mirror/";
const DAY = 24 * 60 * 60 * 1000;
const realFetch = globalThis.fetch;
const realError = console.error;
let asked;

beforeEach(() => {
  asked = [];
  console.error = () => {};
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
});

/** `answer(url, init)` stands in for every registry. */
function registry(answer) {
  globalThis.fetch = async (url, init) => {
    asked.push({ url: String(url), method: init.method, headers: new Headers(init.headers) });
    return answer(String(url), init);
  };
}
const published = (body = "file", headers = {}) =>
  new Response(body, { headers: { "content-length": String(body.length), "content-type": "application/gzip", ...headers } });

function bucket({ refuses = false } = {}) {
  const objects = new Map();
  return {
    objects,
    async get(key) {
      const found = objects.get(key);
      return found
        ? { ...found, body: new Blob([found.bytes]).stream(), size: found.bytes.byteLength, httpEtag: '"copy"' }
        : null;
    },
    async put(key, body, { httpMetadata }) {
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      if (refuses) throw new Error("bucket is down");
      objects.set(key, { bytes, httpMetadata, uploaded: new Date() });
      return {};
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}
const ask = (path, env = {}, init = {}) => handleMirror(new Request(HERE + path, init), env);
const age = (env, key, ms) => (env.MIRROR.objects.get(key).uploaded = new Date(Date.now() - ms));
const TARBALL = "npm/ms/-/ms-2.1.3.tgz";

test("each registry's addresses lead to its own host", () => {
  const leads = {
    "npm/ms": ["https://registry.npmjs.org/ms", false],
    "npm/@types%2fnode": ["https://registry.npmjs.org/@types%2fnode", false],
    "npm/@types/node": ["https://registry.npmjs.org/@types%2fnode", false],
    "npm/@types/node/-/node-22.0.0.tgz": ["https://registry.npmjs.org/@types/node/-/node-22.0.0.tgz", true],
    "pypi/simple/Ruamel.Yaml/": ["https://pypi.org/simple/ruamel-yaml/", false],
    "pypi/files/packages/aa/bb/cc/idna-3.7-py3-none-any.whl": ["https://files.pythonhosted.org/packages/aa/bb/cc/idna-3.7-py3-none-any.whl", true],
    "crates-io/index/it/oa/itoa": ["https://index.crates.io/it/oa/itoa", false],
    "crates-io/index/3/l/log": ["https://index.crates.io/3/l/log", false],
    "crates-io/crates/itoa/itoa-1.0.11.crate": ["https://static.crates.io/crates/itoa/itoa-1.0.11.crate", true],
    "go-proxy/github.com/!burnt!sushi/toml/@v/v1.4.0.zip": ["https://proxy.golang.org/github.com/!burnt!sushi/toml/@v/v1.4.0.zip", true],
    "go-proxy/github.com/spf13/cobra/@v/list": ["https://proxy.golang.org/github.com/spf13/cobra/@v/list", false],
    "go-proxy/github.com/spf13/cobra/@v/main.info": ["https://proxy.golang.org/github.com/spf13/cobra/@v/main.info", false],
    "go-proxy/github.com/spf13/cobra/@latest": ["https://proxy.golang.org/github.com/spf13/cobra/@latest", false],
    "maven/com/google/guava/guava/33.0.0-jre/guava-33.0.0-jre.jar": ["https://repo1.maven.org/maven2/com/google/guava/guava/33.0.0-jre/guava-33.0.0-jre.jar", true],
    "maven/com/google/guava/guava/maven-metadata.xml": ["https://repo1.maven.org/maven2/com/google/guava/guava/maven-metadata.xml", false],
  };
  for (const [path, [url, kept]] of Object.entries(leads)) {
    const { target } = parseMirrorPath(`/v1/mirror/${path}`);
    assert.equal(target?.url, url, path);
    assert.equal(target.kept, kept, path);
  }
});

test("only files count towards the download budget", () => {
  for (const path of [TARBALL, "maven/a/b/1/b-1.jar", "pypi/files/packages/aa/bb/idna-3.7.tar.gz"]) {
    assert.equal(isMirrorFile(`/v1/mirror/${path}`), true, path);
  }
  for (const path of ["npm/ms", "pypi/simple/idna/", "crates-io/index/config.json", "go-proxy/evil", "hex/x"]) {
    assert.equal(isMirrorFile(`/v1/mirror/${path}`), false, path);
  }
  assert.equal(isMirrorFile("/v1/artifacts/x"), false);
});

test("other addresses are refused without asking anyone", async () => {
  registry(() => assert.fail("asked a registry"));
  const refused = [
    "", "npm", "npm/", "hex/x", "constructor/x", "npm/-/v1/search", "npm/a/b", "npm/%2e%2e/x", "npm//evil.example/x",
    "pypi/files/evil", "pypi/files/packages/a%2f..%2fb", "pypi/simple/", "crates-io/index/../../x", "crates-io/index/IT/OA/itoa",
    "go-proxy/evil", "go-proxy/github.com/a/b/@v/x.exe", "maven/pom.xml", `maven/a/${"b".repeat(1100)}`,
  ];
  for (const path of refused) {
    const pathname = `/v1/mirror/${path}`;
    assert.equal(parseMirrorPath(pathname)?.target, null, path);
    assert.equal((await ask(path)).status, 404, path);
  }
  assert.equal(parseMirrorPath("/v1/packages"), null);
  for (const method of ["PUT", "POST", "DELETE"]) assert.equal((await ask(TARBALL, {}, { method })).status, 405);
});

test("a file is kept once and then needs no registry", async () => {
  const env = { MIRROR: bucket() };
  registry(() => published("tarball"));
  const first = await ask(TARBALL, env);
  assert.equal(await first.text(), "tarball");
  assert.equal(first.headers.get("content-type"), "application/gzip");
  registry(() => assert.fail("asked a registry"));
  const second = await ask(TARBALL, env);
  assert.equal(await second.text(), "tarball");
  assert.equal(second.headers.get("x-zed-source"), "mirror-r2");
  assert.deepEqual([...env.MIRROR.objects.keys()], [TARBALL]);
});

test("lists of versions are never kept", async () => {
  const env = { MIRROR: bucket() };
  registry(() => published("{}", { "content-type": "application/json", etag: '"1"' }));
  for (const path of ["npm/ms", "crates-io/index/it/oa/itoa", "go-proxy/github.com/a/b/@v/list", "pypi/simple/idna/"]) {
    const answer = await ask(path, env);
    assert.equal(answer.headers.get("x-zed-source"), "mirror-upstream", path);
    assert.equal(answer.headers.get("etag"), '"1"');
  }
  assert.equal(asked.length, 4);
  assert.equal(env.MIRROR.objects.size, 0);
});

test("only a whole, successful and not too large answer is kept", async () => {
  const answers = {
    missing: () => new Response("no", { status: 404, headers: { "content-length": "2" } }),
    broken: () => new Response("no", { status: 500, headers: { "content-length": "2" } }),
    large: () => published("x", { "content-length": String(65 * 1024 * 1024) }),
    unsized: () => new Response("x"),
    encoded: () => published("x", { "content-encoding": "gzip" }),
  };
  for (const [name, answer] of Object.entries(answers)) {
    const env = { MIRROR: bucket() };
    registry(answer);
    const got = await ask(TARBALL, env);
    assert.equal(got.status, answer().status, name);
    assert.equal(env.MIRROR.objects.size, 0, name);
    if (!got.ok) assert.equal(got.headers.get("cache-control"), "no-store", name);
  }
});

test("a HEAD request keeps nothing", async () => {
  const env = { MIRROR: bucket() };
  registry(() => published());
  assert.equal((await ask(TARBALL, env, { method: "HEAD" })).status, 200);
  assert.equal(asked[0].method, "HEAD");
  assert.equal(env.MIRROR.objects.size, 0);
});

test("a copy is given up when the registry took the file down", async () => {
  for (const status of [404, 410, 451]) {
    const env = { MIRROR: bucket() };
    registry(() => published());
    await ask(TARBALL, env);
    age(env, TARBALL, DAY + 1000);
    registry(() => new Response(null, { status }));
    assert.equal((await ask(TARBALL, env)).status, 404);
    assert.equal(env.MIRROR.objects.size, 0);
  }
});

test("an old copy still answers while the registry is down", async () => {
  const env = { MIRROR: bucket() };
  registry(() => published("tarball"));
  await ask(TARBALL, env);
  age(env, TARBALL, 30 * DAY);
  const down = [() => { throw new Error("no route"); }, () => new Response("no", { status: 503 })];
  for (const answer of down) {
    registry(answer);
    assert.equal(await (await ask(TARBALL, env)).text(), "tarball");
  }
});

test("an old copy that the registry still has is renewed", async () => {
  const env = { MIRROR: bucket() };
  registry(() => published("tarball"));
  await ask(TARBALL, env);
  age(env, TARBALL, DAY + 1000);
  asked = [];
  assert.equal(await (await ask(TARBALL, env)).text(), "tarball");
  assert.deepEqual(asked.map(({ method }) => method), ["HEAD", "GET"]);
  await ask(TARBALL, env);
  assert.equal(asked.length, 2);
});

test("without a working bucket, files still come through", async () => {
  registry(() => published("tarball"));
  for (const env of [{}, { MIRROR: bucket({ refuses: true }) }]) {
    assert.equal(await (await ask(TARBALL, env)).text(), "tarball");
  }
});

test("over the limit, files come through but are not kept", async () => {
  registry(() => published("tarball"));
  const keys = [];
  const env = { MIRROR: bucket(), MIRROR_KEEP_LIMIT: { limit: async ({ key }) => (keys.push(key), { success: false }) } };
  const answer = await ask(TARBALL, env, { headers: { "cf-connecting-ip": "192.0.2.1" } });
  assert.equal(await answer.text(), "tarball");
  assert.deepEqual(keys, ["192.0.2.1"]);
  assert.equal(env.MIRROR.objects.size, 0);
});

test("PyPI's files are fetched here too, in HTML and in JSON", async () => {
  const at = "https://files.pythonhosted.org/packages/aa/bb/idna-3.7.tar.gz";
  for (const body of [`<a href="${at}#sha256=00">idna</a>`, JSON.stringify({ files: [{ url: at }] })]) {
    registry(() => published(body, { "content-type": "text/plain" }));
    const text = await (await ask("pypi/simple/idna/")).text();
    assert.ok(text.includes(`${HERE}pypi/files/packages/aa/bb/idna-3.7.tar.gz`));
    assert.ok(!text.includes("pythonhosted"));
  }
});

test("Cargo's index leads to the crates here", async () => {
  registry(() => assert.fail("asked a registry"));
  assert.deepEqual(await (await ask("crates-io/index/config.json")).json(), {
    dl: `${HERE}crates-io/crates/{crate}/{crate}-{version}.crate`,
  });
});

test("redirects stay within the registry", async () => {
  const to = (location) => new Response(null, { status: 302, headers: { location } });
  registry((url) => (url.endsWith("/moved") ? published("tarball") : to("/moved")));
  assert.equal(await (await ask(TARBALL)).text(), "tarball");
  for (const location of ["https://evil.example/x", "http://registry.npmjs.org/x", "/again"]) {
    registry(() => to(location));
    assert.equal((await ask(TARBALL)).status, 502, location);
    assert.ok(asked.every(({ url }) => url.startsWith("https://registry.npmjs.org/")));
  }
});

test("no login is passed on", async () => {
  registry(() => published("{}"));
  await ask("npm/ms", {}, { headers: { authorization: "Bearer secret", cookie: "a=b", accept: "application/json" } });
  const { headers } = asked[0];
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("accept"), "application/json");
});
