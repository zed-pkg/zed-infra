import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import worker from "./entry.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function request(path, init = {}) {
  return new Request(`https://registry.zpkg.net${path}`, init);
}

test("every registry response identifies the Cloudflare edge boundary", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("denied routes must not perform I/O");
  };

  const response = await worker.fetch(request("/v1/account/me"), {
    ORIGIN_URL: "https://api.zpkg.net",
  });

  assert.equal(response.status, 404);
  assert.equal(response.headers.get("x-zed-edge"), "registry");
  assert.equal(calls, 0);
});

test("health stays available in explicit degraded mode when the Rust origin is down", async () => {
  globalThis.fetch = async () => {
    throw new TypeError("simulated Rust origin outage");
  };

  const response = await worker.fetch(request("/healthz"), {
    ORIGIN_URL: "https://api.zpkg.net",
    ORIGIN_TIMEOUT_MS: "100",
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-zed-edge"), "registry");
  assert.equal(response.headers.get("x-zed-source"), "edge-fallback");
  assert.deepEqual(await response.json(), {
    ok: true,
    db: false,
    degraded: true,
    source: "edge-fallback",
    fallbacks: ["npm-public", "crates-io-public"],
  });
});

test("health reports the database and the bucket when the Workers are the backend", async () => {
  globalThis.fetch = async () => {
    throw new Error("the old API server must not be asked");
  };
  const works = { prepare: () => ({ first: async () => null }) };
  const broken = {
    prepare: () => {
      throw new Error("no database");
    },
  };
  const bucket = { head: async () => null };
  const noBucket = {
    head: async () => {
      throw new Error("no bucket");
    },
  };
  const health = async (DB, ARTIFACTS) => {
    const response = await worker.fetch(request("/healthz"), { REGISTRY_BACKEND: "edge", DB, ARTIFACTS });
    const { ok, db, storage, degraded } = await response.json();
    return [response.status, ok, db, storage, degraded];
  };
  assert.deepEqual(await health(works, bucket), [200, true, true, true, false]);
  assert.deepEqual(await health(broken, bucket), [200, true, false, true, true]);
  assert.deepEqual(await health(undefined, bucket), [200, true, false, true, true]);
  assert.deepEqual(await health(works, noBucket), [503, false, true, false, true]);
});

test("one address has a budget for installs, and a broken counter stops nobody", async () => {
  const keys = [];
  const env = (limit) => ({ REGISTRY_BACKEND: "edge", DB: {}, ARTIFACTS: { head: async () => null, get: async () => null }, INSTALL_LIMIT: { limit } });
  const over = env(async ({ key }) => (keys.push(key), { success: false }));
  const from = (address, method = "GET") => ({ method, headers: address ? { "cf-connecting-ip": address } : {} });
  const path = "/v1/packages/acme/net.http/versions/1.0.0";

  const refused = await worker.fetch(request(path, from("203.0.113.7")), over);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "60");
  assert.equal(refused.headers.get("cache-control"), "no-store");
  assert.equal((await refused.json()).error, "rate_limited");
  await worker.fetch(request(path, from("2001:db8:1:2:3::4")), over);
  assert.deepEqual(keys, ["203.0.113.7", "2001:db8:1:2"]);

  assert.equal((await worker.fetch(request("/healthz", from("203.0.113.7")), over)).status, 200, "health is never refused");
  assert.equal((await worker.fetch(request(path, from(null)), over)).status, 404, "another Worker of ours has no address");
  assert.equal(keys.length, 2);
  const broken = env(async () => {
    throw new Error("no counter");
  });
  assert.equal((await worker.fetch(request(path, from("203.0.113.7")), broken)).status, 404);
});

test("the gateway to other registries counts towards the same budget", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response("v0.1.0", { headers: { "content-type": "text/plain" } });
  };
  const path = `/v1/native/go-proxy?url=${encodeURIComponent("https://proxy.golang.org/golang.org/x/text/@v/list")}`;
  const from = { headers: { "cf-connecting-ip": "203.0.113.7" } };
  const limited = (success) => ({ INSTALL_LIMIT: { limit: async ({ key }) => ({ success: success && key === "203.0.113.7" }) } });

  const refused = await worker.fetch(request(path, from), limited(false));
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "60");
  assert.equal(calls, 0, "nothing is asked upstream");

  const answered = await worker.fetch(request(path, from), limited(true));
  assert.equal(answered.status, 200);
  assert.equal(await answered.text(), "v0.1.0");
  assert.equal(answered.headers.get("x-zed-edge"), "registry");
  assert.equal(calls, 1);
});
