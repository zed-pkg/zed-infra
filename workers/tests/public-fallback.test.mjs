import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";

import { crawlModules } from "./crawl-modules.mjs";

// Node's fetch accepts `redirect: "error"` and workerd throws on it, so only
// workerd can show that the public fallbacks work at all.

const root = fileURLToPath(new URL("../", import.meta.url));

async function get(t, path, outboundService) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "registry",
          modules: crawlModules("registry-proxy/src/index.js").map((module) => ({
            type: "ESModule",
            path: `${root}${module}`,
          })),
          modulesRoot: root,
          compatibilityDate: "2026-08-28",
          compatibilityFlags: ["nodejs_compat"],
          bindings: { ORIGIN_URL: "https://origin.test" },
          outboundService,
        },
      ],
    }),
  );
  t.after(() => mf.dispose());
  return mf.dispatchFetch(`https://registry.zpkg.net${path}`);
}

const npmPackage = {
  name: "left-pad",
  "dist-tags": { latest: "1.3.0" },
  versions: { "1.3.0": { name: "left-pad", version: "1.3.0" } },
};

test("npm answers while the origin is down", async (t) => {
  const response = await get(t, "/v1/packages/npm/left-pad", (request) =>
    new URL(request.url).hostname === "registry.npmjs.org"
      ? Response.json(npmPackage)
      : new Response("down", { status: 503 }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).versions, ["1.3.0"]);
});

test("GitHub releases answer while the origin is down", async (t) => {
  const response = await get(t, "/v1/packages/acme/tool", (request) =>
    request.url === "https://github.com/acme/tool/releases.atom"
      ? new Response(
          `<feed><id>tag:github.com,2008:https://github.com/acme/tool/releases</id>
           <link type="text/html" rel="alternate" href="https://github.com/acme/tool/releases"/>
           <entry><link rel="alternate" type="text/html" href="https://github.com/acme/tool/releases/tag/v1.2.0"/></entry></feed>`,
          { headers: { "content-type": "application/atom+xml" } },
        )
      : new Response("down", { status: 503 }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).versions, ["1.2.0"]);
});

test("a redirect from a public registry is refused, not followed", async (t) => {
  const seen = [];
  const response = await get(t, "/v1/packages/npm/left-pad", (request) => {
    const { hostname } = new URL(request.url);
    seen.push(hostname);
    if (hostname === "registry.npmjs.org") {
      return new Response(null, { status: 302, headers: { location: "https://evil.test/" } });
    }
    return hostname === "evil.test" ? Response.json(npmPackage) : new Response("down", { status: 503 });
  });
  assert.equal(response.status, 503);
  assert.ok(!seen.includes("evil.test"));
});
