#!/usr/bin/env node
/**
 * Keep a copy of every published package file on GitHub Releases, so a locked
 * install still works when zpkg.net, its Workers and R2 are all down.
 *
 * A file's address follows from its SHA-256 alone:
 *
 *   https://github.com/<repo>/releases/download/files-<first 3 hex>/<sha256>.tar.gz
 *
 * A client that has a lockfile needs nothing else, and checks the bytes against
 * the hash it already holds. One release takes at most 1000 files, so they are
 * spread over 4096 releases.
 *
 * It runs in a workflow of the repository that holds the copies, with that
 * repository's own GITHUB_TOKEN. The registry has no GitHub credential.
 */
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const SHA256 = /^[a-f0-9]{64}$/;
const FORMATS = [["tar.gz", "application/gzip"], ["zip", "application/zip"]];
/** GitHub allows about 500 new items an hour. */
const MAX_PER_RUN = 200;

export const releaseTag = (sha256) => `files-${sha256.slice(0, 3)}`;

async function json(fetcher, url, init) {
  const response = await fetcher(url, init);
  if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${url}: ${response.status}`);
  return response.json();
}

async function publishedFiles(fetcher, registry) {
  const files = new Map();
  for (let after = 0; after !== null; ) {
    const page = await json(fetcher, `${registry}/v1/changes?limit=1000&after=${after}`);
    for (const { sha256, size } of page.items) {
      if (!SHA256.test(sha256)) throw new Error(`the registry listed a bad hash: ${sha256}`);
      files.set(sha256, size);
    }
    if (page.next !== null && !(page.next > after)) throw new Error("the registry's list does not advance");
    after = page.next;
  }
  return files;
}

async function download(fetcher, cdn, sha256, size) {
  for (const [extension, type] of FORMATS) {
    const response = await fetcher(`${cdn}/artifacts/${sha256}.${extension}`);
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`download answered ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256 || bytes.length !== size) throw new Error(`got ${bytes.length} bytes with sha256 ${actual}`);
    return { bytes, extension, type };
  }
  throw new Error("the registry lists it, but the CDN does not have it");
}

/** @returns {Promise<{copied: number, left: number, failed: string[]}>} */
export async function copyMissing({ repository, token, registry, cdn, fetcher = fetch, limit = MAX_PER_RUN }) {
  const api = `https://api.github.com/repos/${repository}/releases`;
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "zpkg-release-copies",
    "x-github-api-version": "2022-11-28",
  };
  const releases = new Map();
  for (let page = 1; ; page += 1) {
    const found = await json(fetcher, `${api}?per_page=100&page=${page}`, { headers });
    for (const { id, tag_name: tag } of found) if (tag.startsWith("files-")) releases.set(tag, { id });
    if (found.length < 100) break;
  }

  const present = async (tag) => {
    const release = releases.get(tag);
    if (!release) return new Set();
    if (!release.assets) {
      release.assets = new Set();
      for (let page = 1; ; page += 1) {
        const assets = await json(fetcher, `${api}/${release.id}/assets?per_page=100&page=${page}`, { headers });
        for (const asset of assets) {
          // An upload that broke off leaves an unusable file that blocks its name.
          if (asset.state === "uploaded") release.assets.add(asset.name.split(".")[0]);
          else await fetcher(`${api}/assets/${asset.id}`, { method: "DELETE", headers });
        }
        if (assets.length < 100) break;
      }
    }
    return release.assets;
  };

  const result = { copied: 0, left: 0, failed: [] };
  for (const [sha256, size] of await publishedFiles(fetcher, registry)) {
    const tag = releaseTag(sha256);
    if ((await present(tag)).has(sha256)) continue;
    if (result.copied + result.failed.length >= limit) {
      result.left += 1;
      continue;
    }
    try {
      const { bytes, extension, type } = await download(fetcher, cdn, sha256, size);
      if (!releases.has(tag)) {
        const { id } = await json(fetcher, api, {
          method: "POST",
          headers,
          body: JSON.stringify({ tag_name: tag, name: tag, body: "Package files, named by their SHA-256.", make_latest: "false" }),
        });
        releases.set(tag, { id, assets: new Set() });
      }
      const release = releases.get(tag);
      await json(fetcher, `https://uploads.github.com/repos/${repository}/releases/${release.id}/assets?name=${sha256}.${extension}`, {
        method: "POST",
        headers: { ...headers, "content-type": type },
        body: bytes,
      });
      release.assets.add(sha256);
      result.copied += 1;
    } catch (error) {
      result.failed.push(`${sha256}: ${error.message}`);
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token } = process.env;
  if (!repository || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
  const result = await copyMissing({
    repository,
    token,
    registry: "https://registry.zpkg.net",
    cdn: "https://cdn.zpkg.net",
  });
  console.log(`copied ${result.copied}, left for the next run ${result.left}, failed ${result.failed.length}`);
  for (const failure of result.failed) console.error(failure);
  if (result.failed.length) process.exitCode = 1;
}
