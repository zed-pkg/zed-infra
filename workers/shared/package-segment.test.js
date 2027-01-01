import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { manifestProblem } from "./artifact-manifest.js";
import { isDomainOrg, isPackageCoordinate, orgName, packageName, parsePackageName, reversed } from "./package-segment.js";
import { tarEntry, tarGz } from "../tests/archive.mjs";

// A copy of `conformance/package-names-v1.json` in zed-interfaces and atto-spec.
const { valid, invalid } = JSON.parse(readFileSync(new URL("./package-names-v1.json", import.meta.url), "utf8"));

test("names are read as in zed-interfaces", () => {
  for (const { name, kind, owner, project, package: last } of valid) {
    // Accounts at another code host cannot own packages here yet.
    const wanted = kind === "code-host" ? null : { org: owner.replace(/^@/, ""), name: `${project}.${last}` };
    assert.deepEqual(parsePackageName(name), wanted, name);
    if (wanted) assert.equal(packageName(wanted.org, wanted.name), name);
  }
  for (const { name } of invalid) assert.equal(parsePackageName(name), null, JSON.stringify(name));
});

test("only an org that is a domain has dots, and it has no older two-level packages", () => {
  for (const org of ["com.acme", "uk.co.acme", "xn--p1ai.acme"]) {
    assert.equal(isDomainOrg(org), true, org);
    assert.equal(isPackageCoordinate(org, "net.http"), true, org);
    assert.equal(isPackageCoordinate(org, "http"), false, org);
  }
  for (const org of ["acme", "com.", ".com", "com..acme", "com.ac_me", "../acme", "com.gitlab.acme", "com.github", "1.acme", null]) {
    assert.equal(isDomainOrg(org), false, String(org));
  }
  assert.deepEqual([orgName("acme"), orgName("com.acme"), reversed("acme.co.uk")], ["@acme", "com.acme", "uk.co.acme"]);
});

test("the manifest in an archive has to name a domain's package in full", async () => {
  const problem = (name) => manifestProblem(tarGz(tarEntry("pkg/.atto.pkg.toml", `[package]\nname = "${name}"\n`)), "com.acme.net.http", "1.0.0");
  assert.equal(await problem("com.acme.net.http"), null);
  for (const other of ["http", "@acme.net.http", "com.acme.net.https", "org.acme.net.http"]) assert.match(await problem(other), /name of another package/, other);
});
