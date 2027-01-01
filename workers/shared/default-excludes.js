/**
 * What `zed publish` leaves out of a package unless its manifest says
 * otherwise. The same list as `DEFAULT_EXCLUDES` and `ALWAYS_INCLUDE` in
 * zed-interfaces `src/rust/excludes.rs`. Upper and lower case are the same.
 */
const DOCS = ["README*", "CHANGELOG*"];
const EXCLUDED = `
  .git/** .hg/** .svn/** tests/** src/rust/tests/** test/** spec/** src/test/** **/__tests__/** **/*.test.* **/*.spec.*
  **/*_test.go **/*_test.py **/test_*.py **/conftest.py **/*_test.rb **/*_spec.rb .github/** .gitlab/** .gitlab-ci.yml
  bitbucket-pipelines.yml .circleci/** .travis.yml azure-pipelines.yml .zedignore **/.zedignore .zed/** .zed-pack/** .zpkg.lock
  .zpkg-staging/** zed_modules/** node_modules/** **/node_modules/** target/** **/target/** .dart_tool/** **/.dart_tool/**
  .gradle/** **/.gradle/** build/** **/build/** __pycache__/** **/__pycache__/** .venv/** **/.venv/** _build/** **/_build/**
  deps/** **/deps/**`.trim().split(/\s+/);
const ALWAYS = ["LICENSE*", "LICENCE*", "COPYING*", "NOTICE*", ".zpkg.toml"];

/** `*` stays within one folder, and `**` covers any number of them. */
const PARTS = { "**/": "(?:.*/)?", "/**": "/.+", "*": "[^/]*" };
const matcher = (patterns) => {
  const sources = patterns.map((pattern) => pattern.replace(/^\*\*\/|\/\*\*$|\*|\./g, (part) => PARTS[part] ?? `\\${part}`));
  return new RegExp(`^(?:${sources.join("|")})$`, "i");
};

const excluded = matcher(EXCLUDED);
const docs = matcher(DOCS);
const always = matcher(ALWAYS);

export const isPublished = (path, { includeReadme = false } = {}) =>
  !/(?:^|\/)\.(?:git|hg|jj|svn)(?:\/|$)/i.test(path) &&
  (always.test(path) || !(excluded.test(path) || (!includeReadme && docs.test(path))));
