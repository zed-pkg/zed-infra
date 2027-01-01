import assert from "node:assert/strict";
import { test } from "node:test";

import { controlLine, isPublicUrl, repoControl, resolveTag } from "./repo-control.js";

const ORG = "6b1f7a52-6f0a-4e0e-9a63-0c2f6f3c9a10";
const LINE = controlLine(ORG);
const TOOL = "https://github.com/acme/tool";
const CONTENTS = "/contents/.well-known/zpkg-verify.txt";

/** `repos` maps a name to `{ id, owner, file }`, or to the status GitHub answers. */
function github(repos) {
  const seen = [];
  const get = async (url, { redirect, headers }) => {
    assert.equal(redirect, "manual");
    const path = new URL(url).pathname;
    seen.push({ path, authorization: headers.authorization });
    const wantsFile = path.endsWith(CONTENTS);
    const repo = repos[path.replace("/repos/", "").replace(CONTENTS, "")] ?? 404;
    if (typeof repo === "number") return new Response(null, { status: repo });
    if (!wantsFile) return Response.json({ id: repo.id, owner: { id: repo.owner } });
    return repo.file === undefined ? new Response(null, { status: 404 }) : new Response(repo.file);
  };
  return { get, seen };
}

const answer = (repos, url = TOOL) => repoControl(url, ORG, { get: github(repos).get });
const UNPROVEN = { check: "unproven", repoId: null };

test("a line in the repository or in the owner's .github repository is proof", async () => {
  const file = `# ours\r\n  ${LINE}\r\n`;
  const bare = { id: 7, owner: 1 };
  for (const repos of [
    { "acme/tool": { ...bare, file } },
    { "acme/tool": bare, "acme/.github": { id: 8, owner: 1, file } },
  ]) {
    for (const url of [TOOL, `${TOOL}.git`, "git@github.com:acme/tool.git"]) {
      assert.deepEqual(await answer(repos, url), { check: "proven", repoId: 7 }, url);
    }
  }
});

test("another org's line, part of a line, or no file is not proof", async () => {
  for (const file of ["zpkg-verify=another", `x${LINE}`, `${LINE}0`, undefined]) {
    assert.deepEqual(await answer({ "acme/tool": { id: 7, owner: 1, file } }), UNPROVEN);
  }
  assert.deepEqual(await answer({}), UNPROVEN);
});

test("an old name is not proof, whoever has it now", async () => {
  const taken = { id: 9, owner: 2, file: LINE };
  assert.equal((await answer({ "acme/tool": 301, "acme/.github": taken })).check, "unreadable");
  assert.deepEqual(await answer({ "acme/tool": { id: 7, owner: 1 }, "acme/.github": taken }), UNPROVEN);
  assert.deepEqual(await answer({ "acme/tool": { id: 7, owner: 1 }, "acme/.github": 301 }), UNPROVEN);
});

test("an unusual spelling of a GitHub address is refused without a request", async () => {
  for (const url of [
    "https://GitHub.com/acme/tool", "https://github.com/acme/tool/tree/main", "https://github.com/../tool",
    "https://github.com/acme/tool?x=1", "https://user@github.com/acme/tool", "https://%67ithub.com/acme/tool",
  ]) {
    const { get, seen } = github({});
    assert.equal((await repoControl(url, ORG, { get })).check, "unreadable", url);
    assert.deepEqual(seen, []);
  }
  assert.equal((await answer({}, "https://codeberg.org/acme/tool")).check, "unchecked_host");
});

test("only a public https address or GitHub's ssh form is kept", async () => {
  for (const url of [TOOL, "git@github.com:acme/tool.git", "https://git.example.co.uk/a/b?c=d", "https://xn--bcher-kva.example/x"]) {
    assert.equal(isPublicUrl(url), true, url);
  }
  for (const url of [
    "javascript:alert(1)", "JavaScript://github.com/%0aalert(1)", "data:text/html,x", "http://gitlab.com/a/b", "https://localhost/a",
    "https://git.internal/a", "https://127.0.0.1/a", "https://0x7f.1/a", "https://[::1]/a", "https://user:pw@gitlab.com/a", "https://gitlab.com:8443/a",
    "https://gitlab.com/a\"onclick=x", "https://gitlab.com/<b>", "https://git lab.com/a", "https://gitlab.com/a\n", "git@evil.example:a/b",
    "https:gitlab.com/a", "https://", "", null, 7, `https://gitlab.com/${"a".repeat(2048)}`,
  ]) {
    assert.equal(isPublicUrl(url), false, String(url).slice(0, 60));
    assert.equal((await repoControl(url, ORG, { get: () => assert.fail("asked GitHub") })).check, "unreadable");
  }
});

test("a GitHub failure or a used-up quota is an error, not an answer", async () => {
  for (const status of [401, 403, 429, 503]) await assert.rejects(answer({ "acme/tool": status }), `${status}`);
});

test("GitHub is asked as the OAuth app when it is configured", async () => {
  const { get, seen } = github({});
  await repoControl(TOOL, ORG, { get, credentials: { id: "id", secret: "secret" } });
  assert.equal(seen[0].authorization, `Basic ${btoa("id:secret")}`);
});

/** `answers` maps the end of an API address to a status, a text or an object. */
const gitlab = (answers) => async (url, { redirect }) => {
  assert.equal(redirect, "manual");
  const answer = answers[url.replace("https://gitlab.com/api/v4/projects/", "")] ?? 404;
  if (typeof answer === "number") return new Response(null, { status: answer });
  return typeof answer === "string" ? new Response(answer) : Response.json(answer);
};
const FILE = "7/repository/files/.well-known%2Fzpkg-verify.txt/raw?ref=HEAD";

test("a GitLab project is proven by the same line", async () => {
  const check = (answers, url = "https://gitlab.com/Acme/net/tool.git") => repoControl(url, ORG, { get: gitlab(answers) });
  const project = { id: 7, path_with_namespace: "acme/net/tool" };
  assert.deepEqual(await check({ "Acme%2Fnet%2Ftool": project, [FILE]: `${LINE}\n` }), { check: "proven", repoId: 7 });
  assert.deepEqual(await check({ "Acme%2Fnet%2Ftool": project, [FILE]: "zpkg-verify=another" }), UNPROVEN);
  assert.deepEqual(await check({ "Acme%2Fnet%2Ftool": project }), UNPROVEN);
  assert.deepEqual(await check({}), UNPROVEN);
  assert.equal((await check({ "Acme%2Fnet%2Ftool": 301 })).check, "unreadable", "renamed");
  assert.equal((await check({ "Acme%2Fnet%2Ftool": { ...project, path_with_namespace: "new/tool" } })).check, "unreadable");
  await assert.rejects(check({ "Acme%2Fnet%2Ftool": 429 }));
  for (const url of ["https://gitlab.com/acme", "https://gitlab.com/acme/tool/-/tree/main", "https://GitLab.com/acme/tool", "https://www.gitlab.com/acme/tool", "https://gitlab.com/acme/../tool"]) {
    assert.equal((await repoControl(url, ORG, { get: () => assert.fail("asked GitLab") })).check, "unreadable", url);
  }
});

test("a tag leads to its commit and to the code of that commit", async () => {
  const commit = "a".repeat(40);
  const seen = [];
  const get = (answer) => async (url) => {
    seen.push(url);
    return typeof answer === "number" ? new Response(null, { status: answer }) : new Response(answer);
  };
  assert.deepEqual(await resolveTag(TOOL, "cli/v1.0", { get: get(commit) }), {
    commit, archive: `https://codeload.github.com/acme/tool/tar.gz/${commit}`,
  });
  assert.deepEqual(seen, ["https://api.github.com/repos/acme/tool/commits/tags/cli%2Fv1.0"]);
  assert.deepEqual(await resolveTag("https://gitlab.com/acme/net/tool", "v1", { get: get(JSON.stringify({ commit: { id: commit } })) }), {
    commit, archive: `https://gitlab.com/acme/net/tool/-/archive/${commit}/tool-${commit}.tar.gz`,
  });
  assert.equal(await resolveTag(TOOL, "v2", { get: get(422) }), null);
  for (const tag of ["../../other", "a/../b", "v 1", "", "x?y"]) {
    assert.equal(await resolveTag(TOOL, tag, { get: () => assert.fail("asked GitHub") }), null, tag);
  }
  assert.equal(await resolveTag("https://codeberg.org/acme/tool", "v1", { get: () => assert.fail("asked") }), undefined);
  await assert.rejects(resolveTag(TOOL, "v1", { get: get(403) }));
  await assert.rejects(resolveTag(TOOL, "v1", { get: get("not a commit") }));
});
