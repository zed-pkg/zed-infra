import assert from "node:assert/strict";
import test from "node:test";

import { isPublished } from "./default-excludes.js";

test("the files that zed publish leaves out are left out here", () => {
  for (const path of [
    ".jj/repo/store", "nested/.jj/config.toml", "nested/.git", "lib/.hg/store/data", "tests/a.js", "Tests/deep/a.js", "src/a.test.js", "a.spec.ts", "pkg/x_test.go", "test_x.py", "a/conftest.py", ".github/workflows/ci.yml",
    "README.md", "readme", "CHANGELOG.md", "node_modules/a/b.js", "a/node_modules/b.js", "target/x", "crates/a/target/x", "build/x", "a/build/x",
    "sub/.zedignore", ".gitlab-ci.yml", ".zpkg.lock", "src/__tests__/a.js",
  ]) assert.equal(isPublished(path), false, path);
});

test("everything else is kept, and licences always", () => {
  for (const path of [
    "src/lib.rs", "src/tests/a.js", "contest.js", "docs/README.md", "a.testing", "builds/x", "rebuild", "LICENSE", "license-mit", "NOTICE.txt",
    ".zpkg.toml", "xgitlab-ci.yml", "a/test/b.js", "latest.js", "src/spec/a",
  ]) assert.equal(isPublished(path), true, path);
  assert.equal(isPublished("README.md", { includeReadme: true }), true);
  assert.equal(isPublished("tests/a", { includeReadme: true }), false);
});
