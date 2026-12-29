import assert from "node:assert/strict";
import { test } from "node:test";

import { controlLine, repoControl } from "./repo-control.js";

const ORG = "6b1f7a52-6f0a-4e0e-9a63-0c2f6f3c9a10";

/** `pages` lists the pages that do not simply answer 200. */
function github(files, pages = {}) {
  const seen = [];
  const get = async (url, { method, redirect }) => {
    assert.equal(redirect, "manual");
    if (method === "HEAD") {
      seen.push(url);
      return new Response(null, { status: pages[new URL(url).pathname] ?? 200 });
    }
    const path = new URL(url).pathname.replace("/HEAD/.well-known/zpkg-verify.txt", "");
    seen.push(path);
    const file = files[path];
    return typeof file === "number"
      ? new Response(null, { status: file })
      : new Response(file ?? "404", { status: file === undefined ? 404 : 200 });
  };
  return { get, seen };
}

test("a line in the repository or in the owner's .github repository is proof", async () => {
  const file = `# ours\r\n  ${controlLine(ORG)}\r\n`;
  for (const where of ["/acme/tool", "/acme/.github"]) {
    for (const url of ["https://github.com/acme/tool", "https://github.com/acme/tool.git", "git@github.com:acme/tool.git"]) {
      assert.equal(await repoControl(url, ORG, github({ [where]: file }).get), "proven", `${where} ${url}`);
    }
  }
});

test("another org's line, part of a line, a redirect or no file is not proof", async () => {
  for (const file of ["zpkg-verify=another", `x${controlLine(ORG)}`, `${controlLine(ORG)}0`, 301, undefined]) {
    assert.equal(await repoControl("https://github.com/acme/tool", ORG, github({ "/acme/tool": file }).get), "unproven");
  }
});

test("a name that GitHub redirects is not proof, whoever has the old name now", async () => {
  const line = controlLine(ORG);
  const answer = (files, pages) => repoControl("https://github.com/acme/tool", ORG, github(files, pages).get);
  // The account was renamed, and somebody else registered "acme".
  assert.equal(await answer({ "/acme/.github": line }, { "/acme/tool": 301 }), "unreadable");
  assert.equal(await answer({ "/acme/tool": line }, { "/acme/tool": 301 }), "unreadable");
  assert.equal(await answer({ "/acme/.github": line }, { "/acme/.github": 301 }), "unproven");
  assert.equal(await answer({ "/acme/.github": line }, { "/acme/tool": 404 }), "unproven");
  await assert.rejects(answer({ "/acme/tool": line }, { "/acme/tool": 429 }));
});

test("an unusual spelling of a GitHub address is refused without a request", async () => {
  for (const url of [
    "https://GitHub.com/acme/tool", "https://github.com/acme/tool/tree/main", "https://github.com/../tool",
    "https://github.com/acme/tool?x=1", "https://user@github.com/acme/tool", "https://%67ithub.com/acme/tool",
  ]) {
    const { get, seen } = github({});
    assert.equal(await repoControl(url, ORG, get), "unreadable", url);
    assert.deepEqual(seen, []);
  }
  assert.equal(await repoControl("https://gitlab.com/acme/tool", ORG, github({}).get), "skipped");
});

test("a GitHub failure is an error, not an answer", async () => {
  await assert.rejects(repoControl("https://github.com/acme/tool", ORG, github({ "/acme/tool": 503 }).get));
});
