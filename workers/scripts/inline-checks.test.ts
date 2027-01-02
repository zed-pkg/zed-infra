import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { checkCopy } from "./check-github-release-copy.ts";
import { problemsIn } from "./check-yaml.ts";

const ADDRESS = "https://github.com/acme/http/releases/download/v1/http.tar.gz";
const bytes = Buffer.from("a release");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const good = {
  sidecar: { sha256, size: bytes.length, download_url: ADDRESS },
  npm: { versions: ["1.2.0", "1.3.0"] as unknown },
  direct: bytes,
  proxied: Buffer.from(bytes),
};

const run = (script: string, args: string[], input = "") =>
  spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], { input, encoding: "utf8" });
const folder = (t: TestContext) => {
  const path = mkdtempSync(join(tmpdir(), "zpkg-checks-"));
  t.after(() => rmSync(path, { recursive: true }));
  return path;
};

test("a copy of a release passes only if everything agrees", () => {
  assert.deepEqual(checkCopy(good, ADDRESS), { ok: true, sha256, bytes: 9 });
  assert.equal(checkCopy({ ...good, npm: { versions: { "1.3.0": {} } } }, ADDRESS).ok, true);
  const refused = (change: object, why: RegExp) => assert.throws(() => checkCopy({ ...good, ...change }, ADDRESS), why);
  refused({ proxied: Buffer.from("a releasE") }, /bytes differ/);
  refused({ proxied: bytes.subarray(1) }, /bytes differ/);
  refused({ sidecar: { ...good.sidecar, sha256: "0".repeat(64) } }, /SHA-256/);
  refused({ sidecar: { ...good.sidecar, size: 8 } }, /size/);
  refused({ sidecar: { ...good.sidecar, download_url: `${ADDRESS}x` } }, /address/);
  refused({ npm: { versions: ["1.2.0"] } }, /no version 1\.3\.0/);
  refused({ npm: {} }, /no version 1\.3\.0/);
});

test("the deploy's command reads the downloads and fails when they differ", (t) => {
  const root = folder(t);
  writeFileSync(join(root, "github-sidecar.json"), JSON.stringify(good.sidecar));
  writeFileSync(join(root, "npm.json"), JSON.stringify(good.npm));
  writeFileSync(join(root, "github-asset.tar.gz"), bytes);
  writeFileSync(join(root, "cdn-asset.tar.gz"), bytes);
  const passed = run("check-github-release-copy.ts", [root, ADDRESS]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(JSON.parse(passed.stdout), { ok: true, sha256, bytes: 9 });
  writeFileSync(join(root, "cdn-asset.tar.gz"), "something else");
  assert.equal(run("check-github-release-copy.ts", [root, ADDRESS]).status, 1);
  assert.equal(run("check-github-release-copy.ts", []).status, 1);
});

test("broken YAML is found", () => {
  assert.deepEqual(problemsIn("on: push\njobs:\n  a:\n    runs-on: x\n---\nb: 1\n"), []);
  assert.deepEqual(problemsIn(""), []);
  assert.deepEqual(problemsIn("a: &x 1\nb: *x\nc: !!str 1\n"), []);
  for (const broken of ["a: [1, 2", "a: 1\n  b: 2\n", "a: 'x\n", "a:\n\t- 1\n", "a: 1\na: 2\n", "a: 1\n---\nb: [\n", "a: *nothing\n", "a: !unknown 1\n"]) {
    assert.notEqual(problemsIn(broken).length, 0, JSON.stringify(broken));
  }
});

test("Lambda gets a single image, and no list of them", () => {
  const check = (manifest: string) => run("../../scripts/check-single-image.mts", [], manifest);
  assert.equal(check('{"schemaVersion":2,"config":{},"layers":[]}').status, 0);
  const list = check('{"schemaVersion":2,"manifests":[]}');
  assert.deepEqual([list.status, list.stderr], [1, "error: Lambda destination is still a multi-architecture index\n"]);
  for (const broken of ["", "not json", "null"]) assert.equal(check(broken).status, 1, broken);
});

test("another release ledger is refused", (t) => {
  const path = join(folder(t), "ledger.json");
  const check = (ledger: object) => {
    writeFileSync(path, JSON.stringify(ledger));
    return run("../../scripts/check-release-ledger.mts", [path, "api", "cli"]).status;
  };
  const ledger = { packages: Array(19).fill({}), registry_api_sha: "api", zed_cli_sha: "cli" };
  assert.equal(check(ledger), 0);
  assert.equal(check({ ...ledger, packages: Array(18).fill({}) }), 1);
  assert.equal(check({ ...ledger, registry_api_sha: "x" }), 1);
  assert.equal(check({ ...ledger, zed_cli_sha: "x" }), 1);
  assert.equal(check({}), 1);
});
