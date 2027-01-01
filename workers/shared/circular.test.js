import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { findCircles, MAX_FOLLOWED, newest, ownDependencies } from "./circular.js";
import { parsePackageName } from "./package-segment.js";

const { cases } = JSON.parse(readFileSync(new URL("circular-publish-v1.json", import.meta.url), "utf8"));
const parts = (name) => parsePackageName(name) ?? { org: name.split("/")[0], name: name.split("/")[1] };

/** A registry from `{ "@a.b.c@1.0.0": { "@a.b.d": "=1.0.0" } }`. */
function registry(packages) {
  const split = (full) => [full.slice(0, full.lastIndexOf("@")), full.slice(full.lastIndexOf("@") + 1)];
  const all = Object.entries(packages).map(([full, dependencies]) => ({ ...parts(split(full)[0]), version: split(full)[1], dependencies }));
  const of = (at) => all.filter(({ org, name }) => org === at.org && name === at.name);
  return {
    versionsOf: async (packages) => packages.map((at) => of(at).map(({ version }) => version)),
    dependenciesOf: async (at) => of(at).find(({ version }) => version === at.version)?.dependencies ?? {},
  };
}
const publish = (name, version, dependencies, packages) => findCircles({ ...parts(name), version }, dependencies, registry(packages));

for (const { id, publish: { name, version, dependencies }, registry: packages, circles } of cases) {
  test(`publishing: ${id}`, async () => {
    assert.deepEqual(await publish(name, version, dependencies, packages), { circles });
    // The order of tables does not matter.
    const turned = Object.fromEntries(Object.entries(packages).reverse().map(([full, needs]) => [full, Object.fromEntries(Object.entries(needs).reverse())]));
    assert.deepEqual(await publish(name, version, Object.fromEntries(Object.entries(dependencies).reverse()), turned), { circles });
  });
}

test("a long ring is one circle", async () => {
  const ring = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`@a.b.p${i}@1.0.0`, { [`@a.b.p${(i + 1) % 300}`]: "^1" }]));
  const { circles } = await publish("@a.b.top", "1.0.0", { "@a.b.p7": "^1" }, ring);
  assert.deepEqual(circles.map((path) => path.length), [301]);
});

test("one upload makes us read only so much", async () => {
  const many = Object.fromEntries(Array.from({ length: MAX_FOLLOWED + 1 }, (_, i) => [`@a.b.p${i}`, "=1.0.0"]));
  assert.deepEqual(await publish("@a.b.top", "1.0.0", many, {}), { tooMany: true });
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
  const { circles } = await publish("@a.b.pong", "1.0.0", { "@a.b.ping": "=1.0.0" }, packages);
  assert.equal(circles.length, 1);
});
