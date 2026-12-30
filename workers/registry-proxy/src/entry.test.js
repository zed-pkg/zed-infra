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
