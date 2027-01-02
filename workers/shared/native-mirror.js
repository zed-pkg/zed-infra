/**
 * npm, PyPI, crates.io, Go and Maven Central under an address of zpkg, for the
 * package managers themselves:
 *
 *   npm        npm config set registry https://registry.zpkg.net/v1/mirror/npm/
 *   PyPI       uv pip install --default-index .../v1/mirror/pypi/simple
 *   crates.io  sparse+.../v1/mirror/crates-io/index/
 *   Go         GOPROXY=.../v1/mirror/go-proxy
 *   Maven      <url>.../v1/mirror/maven</url>
 *
 * Lists of versions always come from upstream. A published file never changes,
 * so the first download keeps a copy in R2, and the next ones need no upstream.
 * Nothing here needs D1. Each registry has fixed hosts, and no login is taken
 * or passed on. The package managers check every file against the hash in their
 * own lock.
 *
 * Without the bucket `MIRROR`, everything still works and nothing is kept.
 */
import { USER_AGENT } from "./github-fallback.js";

const PREFIX = "/v1/mirror/";
const MAX_PATH = 1024;
const MAX_REDIRECTS = 3;
/** Larger files pass through and are not kept: the client would wait for the copy. */
const MAX_KEPT_BYTES = 64 * 1024 * 1024;
const MAX_PYPI_LISTING_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
/** How long a copy answers alone before upstream is asked whether it still has the file. */
const RECHECK_MS = 24 * 60 * 60 * 1000;
const LISTING_CACHE = "public, max-age=60";
const FILE_CACHE = "public, max-age=3600";
/** Headers that decide in which form a registry answers. */
const ASKED = ["accept", "if-none-match", "if-modified-since"];
const ANSWERED = ["content-type", "etag", "last-modified"];

const PYPI_FILES = "https://files.pythonhosted.org/";
const segments = "[A-Za-z0-9][A-Za-z0-9._~+!-]*";

const file = (url, hosts) => ({ url, kept: true, hosts });
const listing = (url, more = {}) => ({ url, kept: false, ...more });

/** Where each registry keeps what. `null` for a path that it does not have. */
const REGISTRIES = {
  npm(path) {
    const name = "(?:@[A-Za-z0-9._~-]+/)?[A-Za-z0-9_][A-Za-z0-9._~-]*";
    if (new RegExp(`^${name}/-/${segments}\\.tgz$`).test(path)) return file(`https://registry.npmjs.org/${path}`);
    // npm asks for `@scope%2fname`, and only that finds a package with a scope.
    if (new RegExp(`^${name}$`).test(path)) return listing(`https://registry.npmjs.org/${path.replace("/", "%2f")}`);
    return null;
  },
  pypi(path) {
    const name = path.match(/^simple\/([A-Za-z0-9][A-Za-z0-9._-]*)\/?$/)?.[1];
    if (name) return listing(`https://pypi.org/simple/${name.toLowerCase().replace(/[-_.]+/g, "-")}/`, { rewrite: true });
    if (new RegExp(`^files/packages/(?:${segments}/)+${segments}$`).test(path)) {
      return file(PYPI_FILES + path.slice("files/".length));
    }
    return null;
  },
  "crates-io"(path) {
    if (path === "index/config.json") return { config: true };
    if (/^index\/(?:[12]|3\/[a-z0-9_-]|[a-z0-9_-]{2}\/[a-z0-9_-]{2})\/[a-z0-9_-]+$/.test(path)) {
      return listing(`https://index.crates.io/${path.slice("index/".length)}`);
    }
    if (new RegExp(`^crates/[A-Za-z0-9_-]+/${segments}\\.crate$`).test(path)) return file(`https://static.crates.io/${path}`);
    return null;
  },
  "go-proxy"(path) {
    // Upper case is written `!a`.
    const module = "[a-z0-9.-]+\\.[a-z]+(?:/[a-z0-9!._~+-]+)*";
    const found = path.match(new RegExp(`^${module}/(?:@latest|@v/(list|[A-Za-z0-9!._+-]+\\.(?:info|mod|zip)))$`));
    if (!found) return null;
    const url = `https://proxy.golang.org/${path}`;
    // Anything but a full version, such as `master.info`, can move.
    return /^v\d+\.\d+\.\d+[A-Za-z0-9!.+-]*\.(?:info|mod|zip)$/.test(found[1] ?? "") ? file(url) : listing(url);
  },
  maven(path) {
    if (!new RegExp(`^(?:${segments}/)+${segments}$`).test(path)) return null;
    const url = `https://repo1.maven.org/maven2/${path}`;
    const moves = /(?:^|\/)maven-metadata\.xml|-SNAPSHOT/.test(path);
    return moves ? listing(url) : file(url);
  },
};

/** `{ registry, path, target }`, or null when the address is not of the mirror. `target` is null for an unknown path. */
export function parseMirrorPath(pathname) {
  if (!pathname.startsWith(PREFIX)) return null;
  const rest = pathname.slice(PREFIX.length);
  const slash = rest.indexOf("/");
  const registry = slash > 0 ? rest.slice(0, slash) : rest;
  if (!Object.hasOwn(REGISTRIES, registry) || slash < 0) return { registry, path: "", target: null };
  const path = rest.slice(slash + 1).replace(/^(@[A-Za-z0-9._~-]+)%2f/i, "$1/");
  const safe = path.length <= MAX_PATH && !/%|\\|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(path);
  return { registry, path, target: safe ? REGISTRIES[registry](path) : null };
}

/**
 * Whether the address is that of a published file, which counts towards the
 * download budget. A list of versions often comes without a length, and the
 * budget would take it for a very large file.
 */
export const isMirrorFile = (pathname) => parseMirrorPath(pathname)?.target?.kept === true;

export async function handleMirror(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return problem(405, "method_not_allowed", "the mirror only reads; publish at the registry itself", { allow: "GET, HEAD" });
  }
  const url = new URL(request.url);
  const { registry, path, target } = parseMirrorPath(url.pathname) ?? {};
  if (!target) return problem(404, "not_found", "the mirror has no such address");
  const here = `${url.origin}${PREFIX}${registry}/`;
  try {
    if (target.config) return json({ dl: `${here}crates/{crate}/{crate}-{version}.crate` }, LISTING_CACHE);
    if (target.rewrite) return await pypiListing(request, target.url, here);
    if (target.kept) return await keptFile(request, env, `${registry}/${path}`, target.url);
    return passOn(await upstream(target.url, request), LISTING_CACHE);
  } catch (error) {
    console.error("mirror failed", registry, path, error);
    return problem(502, "upstream_unavailable", `${registry} did not answer; try again shortly`, { "retry-after": "10" });
  }
}

/** PyPI's lists have full addresses of the files. Lead them here. */
async function pypiListing(request, url, here) {
  const answer = await upstream(url, request);
  if (answer.status !== 200) return passOn(answer, LISTING_CACHE);
  const text = await boundedText(answer, MAX_PYPI_LISTING_BYTES);
  return new Response(text.replaceAll(PYPI_FILES, `${here}files/`), {
    status: 200,
    headers: answerHeaders(answer, LISTING_CACHE),
  });
}

async function keptFile(request, env, key, url) {
  const bucket = env.MIRROR;
  const kept = bucket ? await attempt(() => bucket.get(key)) : null;
  if (kept) {
    if (Date.now() - checkedAt(kept) < RECHECK_MS) return fromBucket(kept);
    // A registry takes malware down. A copy must not outlive that for long.
    const still = await attempt(() => upstream(url, new Request(url, { method: "HEAD" })));
    if (still && [404, 410, 451].includes(still.status)) {
      await kept.body.cancel();
      await attempt(() => bucket.delete(key));
      return problem(404, "not_found", "the registry took this file down");
    }
    // While upstream is down, the copy is what keeps installs going.
    if (!still?.ok) return fromBucket(kept);
    await kept.body.cancel();
  }

  const answer = await upstream(url, request);
  const length = Number(answer.headers.get("content-length") ?? NaN);
  const keep =
    bucket && request.method === "GET" && answer.status === 200 && length > 0 && length <= MAX_KEPT_BYTES &&
    !answer.headers.has("content-encoding") && (await mayKeep(request, env));
  if (!keep) return passOn(answer, FILE_CACHE);
  const stored = await attempt(() =>
    bucket.put(key, answer.body, {
      httpMetadata: { contentType: answer.headers.get("content-type") ?? "application/octet-stream" },
      customMetadata: { upstream: url },
    }),
  );
  const copy = stored && (await attempt(() => bucket.get(key)));
  // The body is used up by now, also when the bucket refused it.
  return copy ? fromBucket(copy) : passOn(await upstream(url, request), FILE_CACHE);
}

const checkedAt = (object) => object.uploaded.getTime();

/** A stranger could otherwise fill the bucket with all of npm. */
async function mayKeep(request, env) {
  if (!env.MIRROR_KEEP_LIMIT) return true;
  const key = request.headers.get("cf-connecting-ip") ?? "internal";
  return (await attempt(() => env.MIRROR_KEEP_LIMIT.limit({ key })))?.success === true;
}

/** Null if it fails: without the bucket, upstream still answers. */
async function attempt(action) {
  try {
    return await action();
  } catch (error) {
    console.error("mirror copy", error);
    return null;
  }
}

/** Follows redirects only within the host that was asked. */
async function upstream(url, request) {
  const { host } = new URL(url);
  const headers = new Headers({ "user-agent": USER_AGENT });
  for (const name of ASKED) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const answer = await answered(at, { method: request.method, headers, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(answer.status)) return answer;
    await answer.body?.cancel();
    const next = new URL(answer.headers.get("location") ?? "", at);
    if (next.protocol !== "https:" || next.host !== host) throw new Error(`redirect to ${next.host}`);
    at = next.href;
  }
  throw new Error("too many redirects");
}

/** Upstream must begin to answer in time. A large file may then take longer. */
async function answered(url, init) {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: late.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function boundedText(answer, limit) {
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for await (const chunk of answer.body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error(`more than ${limit} bytes`);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function answerHeaders(answer, cache) {
  const headers = new Headers({ "cache-control": cache, "x-content-type-options": "nosniff", "x-zed-source": "mirror-upstream", vary: "accept" });
  for (const name of ANSWERED) {
    const value = answer.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

function passOn(answer, cache) {
  const good = answer.status === 200 || answer.status === 304;
  const headers = answerHeaders(answer, good ? cache : "no-store");
  const length = answer.headers.get("content-length");
  if (length && !answer.headers.has("content-encoding")) headers.set("content-length", length);
  return new Response(answer.body, { status: answer.status, headers });
}

function fromBucket(object) {
  return new Response(object.body, {
    headers: {
      "cache-control": FILE_CACHE,
      "content-length": String(object.size),
      "content-type": object.httpMetadata?.contentType ?? "application/octet-stream",
      etag: object.httpEtag,
      "x-content-type-options": "nosniff",
      "x-zed-source": "mirror-r2",
    },
  });
}

function json(body, cache) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": cache, "x-content-type-options": "nosniff" },
  });
}

function problem(status, error, message, more = {}) {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...more },
  });
}
