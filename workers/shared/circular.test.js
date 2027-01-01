import assert from "node:assert/strict";
import test from "node:test";

import { findCircle, MAX_FOLLOWED, newest, ownDependencies } from "./circular.js";

/** A registry from `{ "@a.b.c@1.0.0": { "@a.b.d": "=1.0.0" } }`. */
function registry(packages) {
  const split = (full) => [full.slice(0, full.lastIndexOf("@")), full.slice(full.lastIndexOf("@") + 1)];
  const written = ({ org, name }) => (name.includes(".") ? `@${org}.${name}` : `${org}/${name}`);
  return {
    versionsOf: async (at) => Object.keys(packages).map(split).filter(([name]) => name === written(at)).map(([, version]) => version),
    dependenciesOf: async (at) => packages[`${written(at)}@${at.version}`] ?? {},
  };
}
const publish = (name, version, dependencies, packages) =>
  findCircle({ org: "a", name, version }, dependencies, registry(packages));

test("the version that closes a circle is found, with the way round", async () => {
  const two = { "@a.b.ping@1.0.0": { "@a.b.pong": "=1.0.0" } };
  assert.deepEqual(await publish("b.pong", "1.0.0", { "@a.b.ping": "=1.0.0" }, two), {
    path: ["@a.b.pong@1.0.0", "@a.b.ping@1.0.0", "@a.b.pong"],
  });
  const three = { "@a.b.x@1.0.0": { "@a.b.leaf": "^1", "@a.b.y": "^1.0.0" }, "@a.b.y@1.2.0": { "@a.b.z": "=1.0.0" }, "@a.b.leaf@1.0.0": {} };
  assert.deepEqual(await publish("b.z", "1.0.0", { "@a.b.leaf": "^1", "@a.b.x": "^1.0.0" }, three), {
    path: ["@a.b.z@1.0.0", "@a.b.x@1.0.0", "@a.b.y@1.2.0", "@a.b.z"],
  });
  assert.deepEqual(await publish("old", "1.0.0", { "a/old": "^1" }, {}), { path: ["a/old@1.0.0", "a/old"] });
});

test("packages without a circle pass", async () => {
  const diamond = { "@a.b.l@1.0.0": { "@a.b.base": "=1.0.0" }, "@a.b.r@1.0.0": { "@a.b.base": "=1.0.0" }, "@a.b.base@1.0.0": {} };
  assert.equal(await publish("b.top", "1.0.0", { "@a.b.l": "=1.0.0", "@a.b.r": "=1.0.0" }, diamond), null);
  // The first one of a circle names a package that is not there yet.
  assert.equal(await publish("b.ping", "1.0.0", { "@a.b.pong": "=1.0.0" }, {}), null);
  assert.equal(await publish("b.ping", "1.0.0", { "@a.b.pong": "^1" }, {}), null);
  // A circle among others is not this one's doing, and has to end.
  const others = { "@a.b.ping@1.0.0": { "@a.b.pong": "=1.0.0" }, "@a.b.pong@1.0.0": { "@a.b.ping": "=1.0.0" } };
  assert.equal(await publish("b.app", "1.0.0", { "@a.b.ping": "=1.0.0" }, others), null);
});

test("two packages may turn their dependency round in a later version", async () => {
  const before = { "@a.b.one@1.0.0": { "@a.b.two": "^1" }, "@a.b.two@1.0.0": {}, "@a.b.one@1.1.0": {} };
  assert.equal(await publish("b.two", "2.0.0", { "@a.b.one": "^1" }, before), null, "one@1.1.0 no longer needs two");
  assert.deepEqual(await publish("b.two", "2.0.0", { "@a.b.one": "=1.0.0" }, before), {
    path: ["@a.b.two@2.0.0", "@a.b.one@1.0.0", "@a.b.two"],
  });
});

test("one upload makes us read only so much", async () => {
  const many = Object.fromEntries(Array.from({ length: MAX_FOLLOWED + 1 }, (_, i) => [`@a.b.p${i}`, "=1.0.0"]));
  assert.deepEqual(await publish("b.top", "1.0.0", many, {}), { tooMany: true });
});

test("only dependencies from this registry are kept", () => {
  const kept = { "@acme.net.http": "=1.0.0", "com.acme.net.http": "^1", "acme/http": "^1" };
  assert.deepEqual(ownDependencies({ ...kept, "https://x.y": "1", plain: "1", "a/b/c": "1", "@a.b.c": { version: "1" }, "@a.b.d": "1".repeat(200) }), kept);
  for (const odd of [undefined, null, "x", 3, []]) assert.deepEqual(ownDependencies(odd), {});
});

// The answers are those of `zed` itself: `Requirement` and `parse_version` in zed-interfaces.
test("a range takes the version that zed takes", () => {
  const versions = ["0.0.3", "0.1.0", "0.1.9", "0.2.0", "1.0.0", "1.2.3", "1.2.10", "1.3.0", "2.0.0", "2.1.0-rc.1", "2.1.0-rc.10", "2.2.0-rc.1", "odd"];
  for (const [requirement, expected] of [
    ["^1.2.3", "1.3.0"], ["1.2.3", "1.3.0"], ["~1.2.3", "1.2.10"], ["~1", "1.3.0"], ["=1.2.3", "1.2.3"], ["=1.2", "1.2.10"],
    ["^0.1.0", "0.1.9"], ["^0.0.3", "0.0.3"], ["^0.0", "0.0.3"], ["^0", "0.2.0"], ["*", "2.0.0"], ["1.*", "1.3.0"], ["1.2.*", "1.2.10"],
    [">=1, <2", "1.3.0"], [">=1 <2", "1.3.0"], [">1.2", "2.0.0"], [">1.2, <2.0.0", "1.3.0"], ["<1.0.0", "0.2.0"], ["<=1.2", "1.2.10"],
    [">2", undefined], ["^3", undefined], ["odd", "odd"], ["what?", undefined], ["^2.0-rc.1", undefined], ["1.*.3", undefined],
    // A pre-release only for who asks for one of the same version.
    ["^2.1.0-rc.1", "2.1.0-rc.10"], ["^2.0.0-rc.1", "2.0.0"],
  ]) assert.equal(newest(requirement, versions)[0], expected, requirement);
});

test("versions in the spelling of others count too", () => {
  for (const [requirement, versions, expected] of [
    ["^1.0.0-beta.2", ["1.0.0", "1.2.0-alpha"], ["1.0.0"]],
    ["^1", ["1.0.0", "v1.5.0"], ["v1.5.0"]],
    ["^1.0.0", ["v1.0.0"], ["v1.0.0"]],
    ["=1.0.0", ["1.0.0", "v1.0.0", "1.0.0+again"], ["1.0.0", "v1.0.0", "1.0.0+again"]],
    ["^2", ["v2.0.0+incompatible"], ["v2.0.0+incompatible"]],
    [">=2026.0.0, <2027.0.0", ["2025.12.01", "2026.07.24", "2026.08"], ["2026.08"]],
    ["^1.2.0-rc.1", ["1.2rc2", "1.2a1"], ["1.2rc2"]],
    ["^1.2", ["1.2.0", "1.2.0.post1", "1.3.0.dev4"], ["1.2.0", "1.2.0.post1"]],
    ["^18446744073709551615", ["18446744073709551615.0.0", "18446744073709551616.0.0"], ["18446744073709551615.0.0"]],
  ]) assert.deepEqual(newest(requirement, versions), expected, requirement);
});

test("a circle through any spelling of the chosen version is found", async () => {
  const packages = { "@a.b.ping@1.0.0": {}, "@a.b.ping@v1.0.0": { "@a.b.pong": "^1" } };
  assert.deepEqual(await publish("b.pong", "1.0.0", { "@a.b.ping": "=1.0.0" }, packages), {
    path: ["@a.b.pong@1.0.0", "@a.b.ping@v1.0.0", "@a.b.pong"],
  });
});
