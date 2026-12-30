import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { copyMissing, releaseTag } from "./copy-to-github-releases.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const TOKEN = "repo-token";

/** A registry, a CDN and the parts of GitHub's release API that are used. */
function world(files, { corrupt, zip = [] } = {}) {
  const list = files.map((text, i) => ({ seq: i + 1, sha256: digest(text), size: text.length }));
  const byHash = new Map(files.map((text) => [digest(text), text]));
  const releases = [];
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const fetcher = async (input, init = {}) => {
    const url = new URL(input);
    const github = url.hostname.endsWith("github.com");
    assert.equal(Boolean(init.headers?.authorization), github, "the token goes to GitHub only");
    if (url.hostname === "registry.test") {
      const after = Number(url.searchParams.get("after"));
      const items = list.filter((row) => row.seq > after).slice(0, 2);
      return reply({ items, next: items.length === 2 ? items[1].seq : null });
    }
    if (url.hostname === "cdn.test") {
      const [, sha, extension] = url.pathname.match(/^\/artifacts\/([a-f0-9]{64})\.(.+)$/);
      if ((extension === "zip") !== zip.includes(byHash.get(sha))) return reply({}, 404);
      return new Response(byHash.get(sha) === corrupt ? "evil" : byHash.get(sha));
    }
    const page = Number(url.searchParams.get("page"));
    const slice = (rows) => reply(rows.slice((page - 1) * 100, page * 100));
    const at = url.pathname.replace("/repos/zed-pkg/files/releases", "");
    if (url.hostname === "uploads.github.com") {
      const release = releases.find((row) => at === `/${row.id}/assets`);
      release.assets.push({ id: Math.random(), name: url.searchParams.get("name"), state: "uploaded", text: Buffer.from(init.body).toString() });
      return reply({}, 201);
    }
    if (init.method === "DELETE") {
      for (const row of releases) row.assets = row.assets.filter((asset) => at !== `/assets/${asset.id}`);
      return new Response(null, { status: 204 });
    }
    if (at === "" && init.method === "POST") {
      const release = { id: releases.length + 1, tag_name: JSON.parse(init.body).tag_name, assets: [] };
      releases.push(release);
      return reply(release, 201);
    }
    if (at === "") return slice(releases);
    return slice(releases.find((row) => at === `/${row.id}/assets`).assets);
  };
  const run = (options) =>
    copyMissing({ repository: "zed-pkg/files", token: TOKEN, registry: "https://registry.test", cdn: "https://cdn.test", fetcher, ...options });
  return { run, releases, assets: () => releases.flatMap((row) => row.assets.map((asset) => [row.tag_name, asset])) };
}

test("each file is copied once, to the address its hash gives", async () => {
  const github = world(["one", "two", "three", "four", "five"], { zip: ["two"] });
  assert.deepEqual(await github.run(), { copied: 5, left: 0, failed: [] });
  for (const [tag, { name, text }] of github.assets()) {
    assert.equal(tag, releaseTag(digest(text)));
    assert.equal(name, `${digest(text)}.${text === "two" ? "zip" : "tar.gz"}`);
  }
  assert.deepEqual(await github.run(), { copied: 0, left: 0, failed: [] });
});

test("a file with other bytes is not copied, and does not stop the rest", async () => {
  const github = world(["one", "two", "three"], { corrupt: "two" });
  const result = await github.run();
  assert.equal(result.copied, 2);
  assert.match(result.failed[0], new RegExp(`^${digest("two")}: got 4 bytes`));
});

test("a run stops at its limit and the next one carries on", async () => {
  const github = world(["one", "two", "three"]);
  assert.deepEqual(await github.run({ limit: 2 }), { copied: 2, left: 1, failed: [] });
  assert.deepEqual(await github.run({ limit: 2 }), { copied: 1, left: 0, failed: [] });
});

test("an upload that broke off is replaced", async () => {
  const github = world(["one"]);
  const sha = digest("one");
  github.releases.push({ id: 1, tag_name: releaseTag(sha), assets: [{ id: 9, name: `${sha}.tar.gz`, state: "starter" }] });
  assert.equal((await github.run()).copied, 1);
  assert.deepEqual(github.assets().map(([, asset]) => asset.state), ["uploaded"]);
});
