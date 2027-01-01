import test from "node:test";
import assert from "node:assert/strict";
import { addressKey } from "./read-limit.js";
import { identityGate, siteGate, mcpGate, routeBudget } from "./traffic.js";
import { installation, meter } from "./download.js";
import { DownloadBudget } from "../registry-proxy/src/budget.js";

const vector = "v1.1800000000.ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c.9644f3c066f3644a1af5a8917aa21be23ebdd14580f2c66b8b347ba48974f26493a45a518a0e24ad9eb7938ae0a9cb7ace8005c1d3f4bc61b29d22b9f1d1a008";
const target = "https://registry.zpkg.net/v1/artifacts/a";
const request = (ip, url = target, method = "GET") => new Request(url, {
  method, headers: { "cf-connecting-ip": ip, "x-forwarded-for": "1.2.3.4", "x-zpkg-install": vector },
});

test("network bucketing expands compressed prefixes and ignores forwarded headers", () => {
  assert.equal(addressKey(request("2001:db8::1")), addressKey(request("2001:db8:0:0:1::9")));
  assert.notEqual(addressKey(request("2001:db8::1")), addressKey(request("2001:db8:0:1::1")));
  assert.equal(addressKey(request("::ffff:192.0.2.3")), "192.0.2.3");
  assert.equal(addressKey(request("192.0.2.1")), "192.0.2.1");
});

test("separate route counters and an early MCP refusal", async () => {
  for (const [path, name] of Object.entries({
    "/verify/email":"VERIFY", "/verify/email/send":"MAIL",
    "/signup":"SIGNUP", "/verify":"VERIFY", "/account/emails":"MAIL", "/tokens":"SENSITIVE",
  })) assert.equal(routeBudget("POST", path), name + "_LIMIT");
  assert.equal(routeBudget("GET", "/login"), "LOGIN_LIMIT");
  assert.equal(routeBudget("GET", "/callback"), "LOGIN_LIMIT");
  assert.equal(routeBudget("POST", "/publish"), null);
  const keys = [];
  const stop = { limit: ({ key }) => { keys.push(key); return { success: false }; } };
  const req = request("192.0.2.1", "https://app.zpkg.net/login?with=test");
  const url = new URL(req.url);
  const env = { LOGIN_LIMIT: stop, MCP_IP_LIMIT: stop };
  for (const answer of [await siteGate(req, env, url), await mcpGate(req, env), await siteGate(req, env, url, { id: "a" })]) {
    assert.equal(answer.status, 429);
    assert.equal(answer.headers.get("retry-after"), "60");
    assert.equal(answer.headers.get("cache-control"), "no-store");
  }
  assert.deepEqual(keys, ["ip:192.0.2.1", "192.0.2.1", "user:a"]);
  await identityGate(stop, { provider: "abc", subject: "secret" });
  await identityGate(stop, { provider: "abc", subject: "secret" });
  assert.equal(keys[3], keys[4]);
  assert.ok(!keys[3].includes("secret"));
  assert.equal((await mcpGate(req, { MCP_IP_LIMIT: { limit() { throw Error(); } } })).status, 503);
});

test("CLI vector binds time, method, origin and resource", async () => {
  const proof = (url, method = "GET", now = 1800000000) => installation(request("192.0.2.1", url, method), now);
  assert.equal(await proof(target), vector.split(".")[2]);
  for (const url of [target + "b", target + "?x", target.replace("registry", "cdn")]) assert.equal(await proof(url), null);
  assert.equal(await proof(target, "HEAD"), null);
  assert.equal(await proof(target, "GET", 1800000091), null);
});

function namespace() {
  const stores = new Map();
  return {
    stores, idFromName: key => key,
    get(key) {
      if (!stores.has(key)) stores.set(key, new Map());
      const data = stores.get(key);
      const obj = new DownloadBudget({ storage: {
        kv: { get: k => data.get(k), put: (k,v) => data.set(k,v) },
        transactionSync: fn => fn(), getAlarm: () => null, setAlarm: () => {},
      } });
      return { fetch: (url, opts) => obj.fetch(new Request(url, opts)) };
    },
  };
}

test("range reservations, shared IP ceiling, hour/day rollover and HEAD exemptions", async t => {
  t.mock.method(Date, "now", () => 1800000000000);
  const DOWNLOADS = namespace();
  const run = (ip, bytes, method = "GET") => meter(request(ip, target, method), { DOWNLOADS },
    new Response("x", { status: 206, headers: { "content-length": String(bytes) } }));
  await run("192.0.2.1", 100, "HEAD");
  assert.equal(DOWNLOADS.stores.size, 0);
  const gb = 1024 ** 3;
  assert.equal((await run("192.0.2.1", 10 * gb)).status, 206);
  assert.equal((await run("192.0.2.2", 1)).status, 429);
  const usage = DOWNLOADS.stores.get("ip:192.0.2.1").get("usage");
  assert.equal(usage.bytes, 10 * gb);
  usage.count = 30000;
  assert.equal((await run("192.0.2.1", 1)).status, 429);
  Date.now.mock.mockImplementation(() => 1800003600000);
  assert.equal((await run("192.0.2.1", 41 * gb)).status, 429);
  Date.now.mock.mockImplementation(() => 1800086400000);
  assert.equal((await run("192.0.2.1", 1)).status, 206);
});

test("anonymous allowance is shared, signed CLI retains separate headroom", async t => {
  t.mock.method(Date, "now", () => 1800000000000);
  const env = { DOWNLOADS: namespace() };
  const req = request("192.0.2.3");
  req.headers.delete("x-zpkg-install");
  const body = size => new Response("x", { headers: { "content-length": String(size) } });
  assert.equal((await meter(req, env, body(6 * 1024 ** 3))).status, 200);
  assert.equal((await meter(req, env, body(1))).status, 429);
  assert.equal((await meter(request("192.0.2.3"), env, body(1))).status, 200);
});

test("ten anonymous CI jobs sharing one NAT can each fetch 120 four-MiB artifacts", async t => {
  t.mock.method(Date, "now", () => 1800000000000);
  const env = { DOWNLOADS: namespace() };
  const jobs = Array.from({ length: 10 }, async () => {
    const req = request("192.0.2.70");
    req.headers.delete("x-zpkg-install");
    let accepted = 0;
    for (let i = 0; i < 120; i++) {
      const response = await meter(req, env, new Response("x", { headers: { "content-length": String(4 * 1024 ** 2) } }));
      if (response.status === 200) accepted++;
      else assert.equal(response.status, 429);
    }
    return accepted;
  });
  assert.equal((await Promise.all(jobs)).reduce((sum, n) => sum + n), 1200);
});

test("concurrent jobs share the last slots on one /64 and leave other networks independent", async t => {
  t.mock.method(Date, "now", () => 1800000000000);
  const DOWNLOADS = namespace();
  const run = async ip => {
    const req = request(ip);
    req.headers.delete("x-zpkg-install");
    return (await meter(req, { DOWNLOADS }, new Response("a", { headers: { "content-length": "1" } }))).status;
  };
  await run("2001:db8::1");
  const usage = DOWNLOADS.stores.get("ip:2001:db8:0:0").get("usage");
  usage.unsignedCount = 1495;
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => run("2001:db8::" + (i+2))));
  assert.equal(results.filter(x => x === 200).length, 5);
  assert.equal(results.filter(x => x === 429).length, 15);
  assert.equal(await run("2001:db8:0:1::1"), 200);
});

test("independent signed runner keys share a network ceiling", async t => {
  t.mock.method(Date, "now", () => 1800000000000);
  const ns = namespace();
  const debit = (key, network) => ns.get(key).fetch("https://internal/reserve", {
    method: "POST", body: JSON.stringify({ network, size: 1024 }),
  });
  await debit("ip", true);
  await debit("runner-a", false);
  ns.stores.get("runner-a").get("usage").count = 2000;
  assert.equal((await debit("runner-a", false)).status, 429);
  assert.equal((await debit("runner-b", false)).status, 204);
  ns.stores.get("ip").get("usage").count = 30000;
  assert.equal((await debit("ip", true)).status, 429);
});
