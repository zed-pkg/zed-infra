import assert from "node:assert/strict";
import test from "node:test";

import { BUSY, OrgLock, withOrgLock } from "./org-lock.js";

/** The namespace as Cloudflare gives it, with one object for each name. */
function locks() {
  const objects = new Map();
  return {
    objects,
    idFromName: (name) => name,
    get(name) {
      if (!objects.has(name)) {
        const kept = new Map();
        const storage = { get: async (key) => kept.get(key), put: async (key, value) => kept.set(key, value), deleteAll: async () => kept.clear() };
        objects.set(name, { lock: new OrgLock({ storage }), kept, last: Promise.resolve() });
      }
      const object = objects.get(name);
      // One request after the other, as the input gate makes it.
      return { fetch: (url, init) => (object.last = object.last.then(() => object.lock.fetch(new Request(url, init)))) };
    },
  };
}

const hold = (env, org, kind) => {
  let free;
  const entered = new Promise((resolve) => {
    free = { done: withOrgLock(env, org, kind, () => new Promise((leave) => { free.leave = leave; resolve(); })) };
  });
  return entered.then(() => free);
};

test("publishes share the lock, a handover has it alone, and each org has its own", { timeout: 20_000 }, async () => {
  const env = { ORG_LOCK: locks() };
  const [one, two] = [await hold(env, "acme", "shared"), await hold(env, "acme", "shared")];
  assert.equal(await withOrgLock(env, "other", "exclusive", async () => "other org"), "other org");
  let ran = false;
  const refused = await withOrgLock(env, "acme", "exclusive", async () => { ran = true; });
  assert.deepEqual([refused, ran], [BUSY, false]);

  const waiting = withOrgLock(env, "acme", "exclusive", async () => "handed over");
  one.leave("first");
  two.leave("second");
  assert.deepEqual([await one.done, await two.done, await waiting], ["first", "second", "handed over"], "it waits for a moment");

  const alone = await hold(env, "acme", "exclusive");
  assert.deepEqual(
    await Promise.all(["shared", "exclusive"].map((kind) => withOrgLock(env, "acme", kind, async () => "in"))), [BUSY, BUSY]);
  alone.leave();
  await alone.done;
  assert.equal(env.ORG_LOCK.objects.get("acme").kept.size, 0, "nothing stays behind");
});

test("the lock is free after an error, and after a holder that never came back", async (t) => {
  const env = { ORG_LOCK: locks() };
  await assert.rejects(withOrgLock(env, "acme", "exclusive", async () => { throw new Error("no"); }), /no/);
  assert.equal(await withOrgLock(env, "acme", "exclusive", async () => 1), 1);
  const ask = (body) => env.ORG_LOCK.get("acme").fetch("https://org-lock/", { method: "POST", body: JSON.stringify(body) }).then((answer) => answer.json());
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  assert.deepEqual(await ask({ action: "acquire", id: "lost", kind: "exclusive" }), { held: true });
  assert.deepEqual(await ask({ action: "acquire", id: "next", kind: "shared" }), { held: false });
  t.mock.timers.tick(30_001);
  assert.deepEqual(await ask({ action: "acquire", id: "next", kind: "shared" }), { held: true });
  // Its late goodbye does not open the lock of the next one.
  await ask({ action: "release", id: "lost", kind: "exclusive" });
  assert.deepEqual(await ask({ action: "acquire", id: "third", kind: "exclusive" }), { held: false });
});

test("work may take longer than the lock lasts by itself", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
  const env = { ORG_LOCK: locks() };
  const ask = async (action) => {
    const body = JSON.stringify({ action, id: "other", kind: "exclusive" });
    return (await (await env.ORG_LOCK.get("acme").fetch("https://org-lock/", { method: "POST", body })).json()).held;
  };
  const publish = await hold(env, "acme", "shared");
  for (let n = 0; n < 20; n += 1) {
    t.mock.timers.tick(9_000);
    assert.equal(await ask("acquire"), false, `still held after ${(n + 1) * 9} seconds`);
  }
  // It ends while a renewal is on its way, which must not take the lock again.
  t.mock.timers.tick(9_000);
  publish.leave("done");
  assert.equal(await publish.done, "done");
  assert.equal(env.ORG_LOCK.objects.get("acme").kept.size, 0);
  t.mock.timers.tick(60_000);
  assert.equal(await ask("acquire"), true, "nobody renews it any more");
});

test("a renewal that fails does not fail the work", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
  const logged = t.mock.method(console, "error", () => {});
  const env = { ORG_LOCK: locks() };
  const publish = await hold(env, "acme", "shared");
  const { get } = env.ORG_LOCK;
  env.ORG_LOCK.get = () => { throw new Error("unreachable"); };
  t.mock.timers.tick(9_000);
  env.ORG_LOCK.get = get;
  publish.leave("done");
  assert.equal(await publish.done, "done");
  assert.equal(logged.mock.callCount(), 1);
});

/** Until everything that waits for no timer is done. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a lock that stops answering does not hold up finished work", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1000 });
  for (const renewal of [true, false]) {
    const env = { ORG_LOCK: locks() };
    const publish = await hold(env, "acme", "shared");
    const asked = [];
    env.ORG_LOCK.get = () => ({ fetch: (_url, { body }) => { asked.push(JSON.parse(body).action); return new Promise(() => {}); } });
    if (renewal) t.mock.timers.tick(9_000);
    publish.leave("done");
    await settle();
    if (renewal) {
      assert.deepEqual(asked, ["acquire"], "the release waits for the renewal first");
      t.mock.timers.tick(2_500);
      await settle();
    }
    assert.equal(asked.at(-1), "release");
    t.mock.timers.tick(2_500);
    assert.equal(await publish.done, "done");
  }
});

test("a renewal that gets no answer does not stop the next ones", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: 1000 });
  const env = { ORG_LOCK: locks() };
  const publish = await hold(env, "acme", "shared");
  const { get } = env.ORG_LOCK;
  env.ORG_LOCK.get = () => ({ fetch: () => new Promise(() => {}) });
  t.mock.timers.tick(9_000);
  env.ORG_LOCK.get = get;
  for (let n = 0; n < 5; n += 1) {
    t.mock.timers.tick(9_000);
    await settle();
  }
  const body = JSON.stringify({ action: "acquire", id: "other", kind: "exclusive" });
  const answer = await env.ORG_LOCK.get("acme").fetch("https://org-lock/", { method: "POST", body });
  assert.deepEqual(await answer.json(), { held: false }, "still held after 54 seconds");
  publish.leave("done");
  await settle();
  t.mock.timers.tick(2_500);
  assert.equal(await publish.done, "done");
  assert.equal(env.ORG_LOCK.objects.get("acme").kept.size, 0);
});
