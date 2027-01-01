import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { OrgLock } from "./org-lock.js";
import { backUp, TABLES } from "../registry-backup/src/index.js";
import { restoreStatements } from "../scripts/restore-registry-backup.mjs";
import app from "../app-proxy/src/index.js";

test("wrong release and malformed messages leave holders and unrelated durable state intact", async () => {
  const data = new Map([["other", 1]]);
  const lock = new OrgLock({ storage: { get: key => data.get(key), put: (key, value) => data.set(key, value), delete: key => data.delete(key) } });
  const send = (action, kind) => lock.fetch(new Request("https://org-lock/", {
    method: "POST", body: JSON.stringify({ action, id: "test", kind }),
  }));
  assert.equal((await send("acquire", "exclusive")).status, 200);
  assert.equal((await send("bad", "exclusive")).status, 400);
  assert.equal((await send("release", "shared")).status, 409);
  assert.equal(data.get("holders").length, 1);
  await send("release", "exclusive");
  assert.deepEqual([...data], [["other", 1]]);
});

test("never prune after missing or mismatched readback", async () => {
  const DB = { prepare: () => ({ bind: () => ({ all: async () => ({ results: [] }) }) }) };
  let listed = false;
  for (const head of [null, { etag: "different", size: 0 }]) {
    const BACKUPS = {
      put: async (_, body) => ({ etag: "stored", size: body.byteLength }),
      head: async () => head,
      list: async () => { listed = true; },
    };
    await assert.rejects(backUp({ DB, BACKUPS }, Date.now()), /verification failed/);
    assert.equal(listed, false);
  }
});

test("restore keeps closed decisions, clears pending TOTP and rejects unknown manifests", () => {
  const counts = Object.fromEntries(TABLES.map(name => [name, 0]));
  Object.assign(counts, { org_codes: 1, authenticators: 1 });
  const backup = () => gzipSync([{ format: 1, at: "2027-01-01T00:00:00Z" },
    { table: "org_codes", row: { ended_at: 7 } },
    { table: "authenticators", row: { new_secret: "pending" } }, { counts },
  ].map(row => JSON.stringify(row)).join("\n"));
  const statements = restoreStatements(backup());
  assert.match(statements[0], /VALUES \(NULL\)/);
  assert.match(statements[1], /VALUES \(7\)/);
  counts.unrecognized = 0;
  assert.throws(() => restoreStatements(backup()), /manifest/);
});

test("app boundary preserves cookies and CSP while preventing private response caching", async () => {
  async function fetchApp(headers, init) {
    return app.fetch(new Request("https://app.zpkg.net/", { headers }), {
      ACCOUNTS: { fetch: async () => new Response("x", init) },
    });
  }
  const headers = new Headers({ "cache-control": "public", "cdn-cache-control": "public",
    "cloudflare-cdn-cache-control": "public", "content-security-policy": "default-src 'none'" });
  headers.append("set-cookie", "a=1");
  headers.append("set-cookie", "b=2");
  const response = await fetchApp({}, { headers });
  assert.deepEqual(response.headers.getSetCookie(), ["a=1", "b=2"]);
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  for (const item of [response, await fetchApp({}, { status: 503 }), await fetchApp({ cookie: "x=y" }, {}),
      await fetchApp({ authorization: "Bearer example" }, {}), await fetchApp({}, { headers: { "content-type": "text/html" } })]) {
    assert.match(item.headers.get("cache-control"), /no-store/);
    assert.equal(item.headers.has("cdn-cache-control"), false);
    assert.equal(item.headers.has("cloudflare-cdn-cache-control"), false);
  }
  const asset = await fetchApp({}, { headers: { "content-type": "image/png", "cache-control": "public" } });
  assert.equal(asset.headers.get("cache-control"), "public");
});
