import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { encodeNativeCoordinate } from "../../shared/native-registry-catalog.js";
import worker from "./index.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers from `pages` only, and notes what was asked for. */
function serve(pages) {
  const seen = [];
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.zpkg.net/")) return new Response(null, { status: 503 });
    seen.push(url);
    const page = pages[url];
    if (!page) throw new Error(`unexpected fetch ${url}`);
    return typeof page === "function" ? page(new Headers(init?.headers)) : Response.json(page);
  };
  return seen;
}

async function get(org, name) {
  const key = /^[a-z0-9-]+$/.test(name) ? name : encodeNativeCoordinate(name);
  const response = await worker.fetch(
    new Request(`https://registry.zpkg.net/v1/packages/${org}/${key}`),
    { ORIGIN_URL: "https://api.zpkg.net" },
  );
  return { status: response.status, body: await response.json() };
}

test("a registry's aliases and other spellings get the one name, without a lookup", async () => {
  const seen = serve({});
  for (const [org, name, right] of [
    ["npmjs", "left-pad", "npm/left-pad"],
    ["cargo", "serde", "crates-io/serde"],
    ["pypi", "typing_extensions", "pypi/typing-extensions"],
    ["pypi", "Zope.Interface", "pypi/zope-interface"],
    ["nuget", "Newtonsoft.Json", "nuget/newtonsoft.json"],
    ["packagist", "Psr/Log", "packagist/psr/log"],
  ]) {
    const { status, body } = await get(org, name);
    assert.equal(status, 404, `${org}/${name}`);
    assert.equal(body.message, `use the name ${right}`);
  }
  assert.deepEqual(seen, []);
});

test("a crate is found only as its owner spells it", async () => {
  const crate = { crate: { id: "serde_json" }, versions: [{ num: "1.0.0" }] };
  serve({
    "https://crates.io/api/v1/crates/serde_json": crate,
    "https://crates.io/api/v1/crates/serde-json": crate,
  });
  assert.equal((await get("crates-io", "serde_json")).status, 200);
  assert.equal((await get("crates-io", "serde-json")).status, 404);
});

test("a Terraform module is found only as its owner spells it", async () => {
  const root = "https://registry.terraform.io/v1/modules";
  const module = { namespace: "Azure", name: "naming", provider: "azurerm" };
  const versions = { modules: [{ versions: [{ version: "0.4.2" }] }] };
  serve({
    [`${root}/Azure/naming/azurerm`]: module,
    [`${root}/azure/naming/azurerm`]: module,
    [`${root}/Azure/naming/azurerm/versions`]: versions,
    [`${root}/azure/naming/azurerm/versions`]: versions,
  });
  assert.equal((await get("terraform", "Azure/naming/azurerm")).status, 200);
  assert.equal((await get("terraform", "azure/naming/azurerm")).status, 404);

  // No description means no answer, not a missing package.
  serve({
    [`${root}/Azure/naming/azurerm`]: () => new Response(null, { status: 500 }),
    [`${root}/Azure/naming/azurerm/versions`]: versions,
  });
  assert.equal((await get("terraform", "Azure/naming/azurerm")).status, 503);
});

test("a package that its registry does not have is not found", async () => {
  serve({
    "https://registry.npmjs.org/no-such": () => Response.json({}, { status: 404 }),
  });
  assert.equal((await get("npm", "no-such")).status, 404);
});

test("npm's short answer is used when the full one is too long", async () => {
  const body = { "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { dist: {} } } };
  const asked = [];
  serve({
    "https://registry.npmjs.org/big": (headers) => {
      asked.push(headers.get("accept"));
      const full = asked.length === 1;
      return Response.json(full ? { ...body, readme: "x".repeat(2 * 1024 * 1024) } : body);
    },
  });
  const { status, body: metadata } = await get("npm", "big");
  assert.equal(status, 200);
  assert.equal(metadata.latest, "1.0.0");
  assert.equal(asked[1], "application/vnd.npm.install-v1+json");
});

test("Go versions are not compared as semver", async () => {
  serve({
    "https://proxy.golang.org/github.com/acme/kit/@v/list": () => {
      const response = new Response("v1.0.0\n", { headers: { "content-type": "text/plain" } });
      Object.defineProperty(response, "url", {
        value: "https://proxy.golang.org/github.com/acme/kit/@v/list",
      });
      return response;
    },
  });
  assert.equal((await get("go-proxy", "github.com/acme/kit")).body.version_scheme, "opaque");
});
