/**
 * Publishing to R2 from the edge, for the window where no zed-api-server
 * origin is running.
 *
 * This path is deliberately narrower than the origin's:
 *
 * - It is off unless `EDGE_PUBLISH_ENABLED` is exactly "true" *and* something
 *   can authenticate a publisher: the accounts database, or the operator's
 *   `EDGE_PUBLISH_TOKEN`. Two switches on purpose: the flag is reviewed
 *   configuration, so turning the path off is a one-line rollback that does
 *   not depend on a secret having been deleted somewhere else. A registry that
 *   accepts anonymous writes is a supply-chain attack waiting to happen, so
 *   either one missing keeps the old 503.
 * - With the accounts database bound as `DB`, a user's token publishes only to
 *   orgs that user belongs to, and the package name is reserved first. The
 *   operator token proves "may publish", not "owns this org"; it can publish
 *   anywhere and is recorded as the operator.
 * - Versions are immutable, and atomically so. The version document is
 *   written with `If-None-Match: *`, which R2 evaluates as a single
 *   create-if-absent operation: of any number of concurrent publishes of one
 *   coordinate exactly one establishes it and the rest get 409. A
 *   check-then-write would let two racers both observe absence and the last
 *   writer win, which is precisely the swap consumers pin `sha256` against.
 * - There is no stored package index. A listing kept as a document is a
 *   read-modify-write, and two concurrent publishes of *different* versions
 *   could each erase the other from it. The listing is derived from the
 *   version documents instead, so it cannot disagree with them.
 * - The uploaded bytes are hashed here and must match the digest the client
 *   declared, which is what the origin does and what `zed publish` documents.
 *
 * - The Atto manifest in the archive must have the name it is published by,
 *   because the compilers read the name there.
 *
 * - Every archive is scanned (`package-scan.js`). One with a live token in it is
 *   refused; everything else that is found is kept and shown.
 *
 * Everything written lands under the same R2 keys the CDN Worker already
 * serves, so a package published this way is readable by the existing public
 * path with no further deployment.
 */

import { manifestProblem, readManifest } from "./artifact-manifest.js";
import { findCircles, MAX_DEPENDENCIES, MAX_FOLLOWED, ownDependencies } from "./circular.js";
import { ghcrRepositoryPath, pushArtifactToGhcr } from "./ghcr.js";
import { isOtherRegistryName } from "./native-registry-catalog.js";
import { orgKeys, signatureProblem } from "./org-keys.js";
import { refusalOf, scanArchive } from "./package-scan.js";
import { isPackageCoordinate, packageName, splitPackageSegment } from "./package-segment.js";
import { BUSY, withOrgLock } from "./org-lock.js";
import { stillMayPublish } from "./org-transfers.js";
import { countUpload, hasMembers, hasVersions, installableVersions, mayWrite, orgId, reachedLimit, recordVersion, recordYank, reservePackage, tokenPrincipal, wasRemoved } from "./registry-db.js";
import { movedTo } from "./package-moves.js";
import { CONTROL_FILE, controlLine, isPublicUrl, repoControl } from "./repo-control.js";
import { saveScan } from "./version-scans.js";
import { permitsPublicVisibility, requirePublicObject, NonPublicObjectError } from "./public-visibility.js";

export const PUBLISH_META_FIELD = "meta";
export const PUBLISH_ARTIFACT_FIELD = "artifact";

/**
 * Deliberately far below the CDN's 110 MiB read ceiling. Multipart parsing
 * buffers the body and hashing needs the bytes, so an upload is resident more
 * than once inside a Worker's memory limit. Packages larger than this publish
 * through the origin, which streams.
 */
export const MAX_PUBLISH_ARTIFACT_BYTES = 32 * 1024 * 1024;
export const MAX_PUBLISH_META_BYTES = 1024 * 1024;
export const MAX_METADATA_LIST_PAGES = 10;
export const MAX_METADATA_LIST_OBJECTS = 10000;

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_MIRRORS = 20;
/** Lists of packages, and the backup, carry it for every package. In characters. */
export const MAX_DESCRIPTION = 1000;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** Artifact formats the CDN Worker knows how to serve. */
export const ARTIFACT_EXTENSIONS = Object.freeze({
  "tar.gz": "tar.gz",
  targz: "tar.gz",
  tgz: "tar.gz",
  gzip: "tar.gz",
  zip: "zip",
});

export function artifactExtension(format) {
  if (format === undefined || format === null || format === "") return "tar.gz";
  if (typeof format !== "string") return null;
  return ARTIFACT_EXTENSIONS[format.toLowerCase()] ?? null;
}

export function artifactKey(sha256, format) {
  const extension = artifactExtension(format);
  if (!SHA256.test(sha256) || !extension) return null;
  return `artifacts/${sha256}.${extension}`;
}

export function versionMetadataKey(org, name, version) {
  if (!isPackageCoordinate(org, name) || !VERSION.test(version)) return null;
  return `metadata/${org}/${name}/versions/${version}.json`;
}

export function packageIndexKey(org, name) {
  if (!isPackageCoordinate(org, name)) return null;
  return `metadata/${org}/${name}/index.json`;
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Compare two secrets without leaking their length or a prefix match.
 *
 * Both sides are hashed to a fixed 32 bytes first: a direct comparison of the
 * raw strings would return early on the first differing byte and would also
 * reveal the secret's length through timing.
 */
export async function secretsMatch(presented, expected) {
  if (typeof presented !== "string" || typeof expected !== "string") return false;
  if (presented.length === 0 || expected.length === 0) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(presented)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index] ^ b[index];
  return difference === 0;
}

export function bearerToken(request) {
  const header = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/** Whether edge publishing is configured at all. */
export function edgePublishEnabled(env) {
  return Boolean(
    env && env.ARTIFACTS && (env.DB || env.EDGE_PUBLISH_TOKEN) && env.EDGE_PUBLISH_ENABLED === "true",
  );
}

/** Who is asking: the operator, a user's token, or null. */
export async function authenticate(request, env) {
  if (!edgePublishEnabled(env)) return null;
  const presented = bearerToken(request);
  if (!presented) return null;
  if (await secretsMatch(presented, env.EDGE_PUBLISH_TOKEN)) return { operator: true };
  return env.DB ? tokenPrincipal(env.DB, presented) : null;
}

/** Null when this request has one of these permissions in `org`, otherwise the refusal. */
export async function refuseWrite(principal, env, org, scopes) {
  if (!principal) {
    return {
      status: 401,
      body: { error: "unauthorized", detail: "edge publishing requires a valid bearer token" },
    };
  }
  if (principal.operator) {
    // An org with members is theirs. The operator's token is only for orgs
    // that nobody holds.
    if (!env.DB || !(await hasMembers(env.DB, org))) return null;
    return {
      status: 403,
      body: { error: "org_has_owner", detail: `${org} belongs to its members; the operator may not change it` },
    };
  }
  if (!scopes.some((scope) => principal.scopes.includes(scope))) return refuseScope(scopes[0]);
  if (await mayWrite(env.DB, principal, org)) return null;
  return {
    status: 403,
    body: { error: "not_an_org_member", detail: `this token may not change ${org}` },
  };
}

/** Null when this request may publish to `org`, otherwise the refusal. */
export async function refuseUpload(principal, env, org) {
  const refusal = await refuseWrite(principal, env, org, ["packages:publish", "packages:create"]);
  if (refusal || !isOtherRegistryName(org)) return refusal;
  return { status: 403, body: { error: "org_reserved", detail: `${org} is the name of another package registry` } };
}

export function refuseScope(scope) {
  return {
    status: 403,
    body: { error: "token_scope", detail: `this token lacks the permission ${scope}; create one that has it at https://app.zpkg.net/tokens` },
  };
}

export const githubCredentials = (env) =>
  env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET ? { id: env.GITHUB_CLIENT_ID, secret: env.GITHUB_CLIENT_SECRET } : null;

/**
 * `{ check, repoId }` to keep with the version, or `{ refusal }`. The operator
 * credential vouches for the repository itself.
 */
async function checkRepository(principal, env, id, org, meta) {
  if (principal.operator) return { check: "operator", repoId: null };
  const url = meta.manifest.package.repository?.url;
  const answer = typeof url === "string" && url !== ""
    ? await repoControl(url, id, { credentials: githubCredentials(env) })
    : { check: "unreadable" };
  if (answer.check === "unreadable") {
    return { refusal: {
      status: 400,
      body: { error: "invalid_repository_url", detail: "write the repository as an https address, on GitHub and GitLab as https://github.com/owner/repo with its current name" },
    } };
  }
  if (answer.check !== "unproven") return answer;
  return { refusal: {
    status: 403,
    body: {
      error: "repository_not_verified",
      detail: `${url} does not name org \`${org}\`. Add the line \`${controlLine(id)}\` to \`${CONTROL_FILE}\` on `
        + "its default branch, or on GitHub in the owner's `.github` repository to cover all of the owner's repositories, "
        + "then publish again",
    },
  } };
}

async function archivedDependencies(env, { org, name, version }, { sha256, format }) {
  const key = artifactKey(sha256, format);
  const object = key && (await env.ARTIFACTS.get(key));
  if (!object) return {};
  if (object.size > MAX_PUBLISH_ARTIFACT_BYTES) {
    await object.body.cancel();
    return {};
  }
  const { dependencies } = await readManifest(new Uint8Array(await object.arrayBuffer()), packageName(org, name), version);
  return ownDependencies(dependencies);
}

/** How many circles a refusal names. All of them count. */
const MAX_NAMED = 10;

/**
 * Null when neither this version nor anything it depends on is in a circle of
 * packages. Nobody may publish or restore one, whatever their token.
 */
async function refuseCircles(env, route, dependencies) {
  let older = Promise.resolve();
  const { circles, tooMany } = await findCircles(route, dependencies, {
    versionsOf: (packages) => installableVersions(env.DB, packages),
    dependenciesOf: async (wanted) => {
      // One that is not public cannot be installed, so it counts as not there.
      const document = await readJsonObject(env, versionMetadataKey(wanted.org, wanted.name, wanted.version)).catch(() => null);
      if (document === null || document.dependencies) return document?.dependencies ?? {};
      // From before we kept them. One after the other, because an archive can be large.
      const read = older.then(() => archivedDependencies(env, wanted, document));
      older = read;
      return read;
    },
  });
  if (tooMany) {
    return refusal("too_many_dependencies", `it leads to more than ${MAX_FOLLOWED} dependencies, and so many cannot be checked for circular dependencies`);
  }
  if (circles.length === 0) return null;
  const named = circles.slice(0, MAX_NAMED).map((path) => path.join(" -> "));
  const more = circles.length > MAX_NAMED ? `; and ${circles.length - MAX_NAMED} more` : "";
  return refusal(
    "circular_dependency",
    `packages that depend on each other are not accepted. Circular dependencies found: ${named.join("; ")}${more}. Move what they share into a package of its own, or make them one package`,
  );
}

const refusal = (error, detail) => ({ status: 422, body: { error, detail } });

/**
 * Check the client's declared metadata against the URL it published to.
 *
 * Returns `null` when acceptable, or a `{ status, code, detail }` problem. The
 * URL is the authority: a body that disagrees with it is refused rather than
 * reconciled, so a publish can never land under coordinates the caller did not
 * name in the request line.
 */
export function validatePublishMeta(meta, route) {
  if (!meta || typeof meta !== "object") {
    return { status: 400, code: "invalid_publish_meta", detail: "meta part is not a JSON object" };
  }
  const pkg = meta.manifest && meta.manifest.package;
  if (!pkg || typeof pkg !== "object") {
    return { status: 400, code: "invalid_publish_meta", detail: "meta.manifest.package is missing" };
  }
  const segment = pkg.project === undefined ? pkg.name : `${pkg.project}.${pkg.name}`;
  if (pkg.org !== route.org || segment !== route.name || pkg.version !== route.version) {
    return {
      status: 422,
      code: "publish_identity_mismatch",
      detail: "meta.manifest.package does not match the published coordinates",
    };
  }
  // The operator credential grants no private namespace authorization. Never
  // downgrade explicit private/unknown visibility into a public R2/GHCR copy.
  if (!permitsPublicVisibility(meta) || !permitsPublicVisibility(pkg)) {
    return {
      status: 422,
      code: "edge_publication_requires_public_visibility",
      detail: "non-public publication requires the registry origin",
    };
  }
  // These end up in public answers, whoever publishes.
  const repoUrl = pkg.repository?.url;
  if (repoUrl !== undefined && repoUrl !== "" && !isPublicUrl(repoUrl)) {
    return { status: 400, code: "invalid_repository_url", detail: "write the repository as an https address with a public host" };
  }
  if (typeof pkg.description === "string" && pkg.description.length > MAX_DESCRIPTION) {
    return { status: 422, code: "description_too_long", detail: `a description may have at most ${MAX_DESCRIPTION} characters` };
  }
  if (!validMirrors(meta.mirrors)) {
    return { status: 422, code: "invalid_publish_meta", detail: "every address in meta.mirrors must be https with a public host" };
  }
  if (typeof meta.sha256 !== "string" || !SHA256.test(meta.sha256)) {
    return { status: 422, code: "invalid_publish_meta", detail: "meta.sha256 is not a sha256" };
  }
  if (!Number.isInteger(meta.size) || meta.size < 0) {
    return { status: 422, code: "invalid_publish_meta", detail: "meta.size is not a byte count" };
  }
  if (typeof meta.vcs_tag !== "string" || meta.vcs_tag === "") {
    return { status: 422, code: "invalid_publish_meta", detail: "meta.vcs_tag is required" };
  }
  // A signature covers the time the publisher wrote, so it has to be there.
  const signed = Array.isArray(meta.signatures) && meta.signatures.length > 0;
  if (meta.published_at == null ? signed : !isTimestamp(meta.published_at)) {
    return { status: 422, code: "invalid_publish_meta", detail: "meta.published_at is not an RFC 3339 time" };
  }
  if (artifactExtension(meta.format) === null) {
    return { status: 422, code: "invalid_publish_meta", detail: "meta.format is not a known format" };
  }
  return null;
}

function validMirrors(mirrors) {
  if (mirrors === undefined || mirrors === null) return true;
  return Array.isArray(mirrors) && mirrors.length <= MAX_MIRRORS && mirrors.every((mirror) => {
    if (mirror === null || typeof mirror !== "object") return false;
    const { url, alternate_urls: others = [] } = mirror;
    return (url === undefined || url === null || isPublicUrl(url)) && Array.isArray(others) && others.every(isPublicUrl);
  });
}

function isTimestamp(value) {
  return typeof value === "string" && TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
}

/** `{ project, name }`, or only `{ name }` for an older two-level package. */
function packageLevels(segment) {
  const { project, name } = splitPackageSegment(segment);
  return project === null ? { name } : { project, name };
}

/**
 * The version document consumers read.
 *
 * `download_url` points at the public CDN rather than at this Worker: the CDN
 * already serves content-addressed objects straight from the same bucket, so
 * an install never needs the registry host to be up.
 *
 * `published_at` is what the publisher wrote and may have signed, so it stays
 * as it is. `registry_received_at` is our clock: installers wait some days
 * before they pick up a new release, and a publisher could date one back.
 *
 * `checks` says what we looked at ourselves. The rest is the publisher's word:
 * nobody here compared the tag, commit or signatures with anything, except for
 * those in `checked`: a signature was made with a key of the org, and the tag
 * and commit are of code that we fetched by that tag.
 */
export function buildVersionMetadata({ route, meta, sha256, size, cdnBase, receivedAt, orgId, repoCheck = "none", checked = [], dependencies = {} }) {
  const extension = artifactExtension(meta.format);
  const metadata = {
    org: route.org,
    ...packageLevels(route.name),
    version: route.version,
    sha256,
    size,
    format: meta.format ?? "tar.gz",
    vcs_tag: meta.vcs_tag,
    download_url: `${cdnBase.replace(/\/+$/, "")}/artifacts/${sha256}.${extension}`,
    published_at: meta.published_at ?? receivedAt,
    registry_received_at: receivedAt,
    yanked: false,
  };
  // Changes when the org changes hands, so zed can ask before it moves a
  // project to a version from somebody else.
  if (orgId) metadata.owner_id = orgId;
  if (typeof meta.vcs_commit === "string" && meta.vcs_commit !== "") {
    metadata.vcs_commit = meta.vcs_commit;
  }
  // The facts a package listing needs, kept on the version that declared them
  // so the listing can be derived instead of separately maintained.
  const repository = meta.manifest?.package?.repository;
  if (repository && typeof repository.url === "string") {
    metadata.package = {
      repo_url: repository.url,
      vcs: typeof repository.vcs === "string" ? repository.vcs : "git",
    };
    if (typeof meta.manifest.package.description === "string") {
      metadata.package.description = meta.manifest.package.description;
    }
  }
  // Also when there are none: a document without them is from before we kept them.
  metadata.dependencies = dependencies;
  if (Array.isArray(meta.mirrors) && meta.mirrors.length > 0) metadata.mirrors = meta.mirrors;
  // Carried through untouched, also from an org without a registered key.
  if (Array.isArray(meta.signatures) && meta.signatures.length > 0) {
    metadata.signatures = meta.signatures;
  }
  return { ...metadata, checks: checksOf(metadata, repoCheck, checked) };
}

function checksOf(metadata, repoCheck, checked = []) {
  const claims = ["vcs_tag", "vcs_commit", "signatures"].filter((claim) => metadata[claim] !== undefined);
  return { repository: repoCheck, ...Object.fromEntries(claims.map((claim) => [claim, checked.includes(claim) ? "checked" : "unchecked"])) };
}

/**
 * Serve a published version document straight from the bucket.
 *
 * This is what makes a package installable while the origin is down: the
 * version document carries the digest and a CDN download URL, and both were
 * written by a publish that proved the digest.
 */
export async function r2VersionMetadata(env, route) {
  if (!env || !env.ARTIFACTS) return null;
  const key = versionMetadataKey(route.org, route.name, route.version);
  if (!key) return null;
  const metadata = await readJsonObject(env, key);
  // A version from before these checks has to say so too.
  return metadata && { ...metadata, checks: metadata.checks ?? checksOf(metadata, "none") };
}

/**
 * The package listing, derived from the version documents.
 *
 * Newest first by the time each version was received. A yank rewrites the
 * document, so the upload time alone would make an old version the newest. The package-level facts come from the newest
 * version, which is the most recent statement the publisher made about them.
 *
 * Throws when the database cannot be asked for the keys of the org. Without
 * them `zed` would take a version that lost its signature. What a lockfile
 * pins needs only `r2VersionMetadata`, which works without the database.
 */
export async function r2PackageMetadata(env, route) {
  if (!env || !env.ARTIFACTS) return null;
  const indexKey = packageIndexKey(route.org, route.name);
  if (!indexKey) return null;
  const prefix = `metadata/${route.org}/${route.name}/versions/`;

  const objects = [];
  const cursors = new Set();
  let pages = 0;
  let cursor;
  do {
    let page;
    try {
      page = await env.ARTIFACTS.list({ prefix, cursor, limit: 1000, include: ["customMetadata"] });
    } catch {
      return null;
    }
    pages += 1;
    if (!page || !Array.isArray(page.objects) || typeof page.truncated !== "boolean") {
      return null;
    }
    // A restriction is terminal, not an invitation to guess a public mirror.
    // Do not expose even the version names of a marked non-public package.
    for (const object of page.objects) {
      requirePublicObject(object);
    }
    if (objects.length + page.objects.length > MAX_METADATA_LIST_OBJECTS) {
      return null;
    }
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
    if (page.truncated) {
      if (pages >= MAX_METADATA_LIST_PAGES || typeof cursor !== "string"
          || cursor.length === 0 || cursors.has(cursor)) {
        return null;
      }
      cursors.add(cursor);
    }
  } while (cursor);

  const published = objects
    .filter((object) => object.key.endsWith(".json") && object.customMetadata?.yanked !== "true")
    .sort((a, b) => Date.parse(receivedTime(b)) - Date.parse(receivedTime(a)));
  if (published.length === 0) return null;

  const versions = published.map((object) => object.key.slice(prefix.length, -".json".length));
  const newest = await readJsonObject(env, published[0].key);
  if (!newest) {
    return null;
  }
  const facts = typeof newest.package === "object" ? newest.package : {};
  const metadata = {
    org: route.org,
    ...packageLevels(route.name),
    vcs: typeof facts.vcs === "string" ? facts.vcs : "git",
    repo_url: typeof facts.repo_url === "string" ? facts.repo_url : "",
    latest: versions[0],
    tags: [],
    versions,
    checks: { repository: newest.checks?.repository ?? "none" },
  };
  if (typeof facts.description === "string") metadata.description = facts.description;
  const keys = env.DB ? await orgKeys(env.DB, route.org) : [];
  if (keys.length > 0) metadata.signing_keys = keys;
  return metadata;
}

/** Versions from before this was recorded were never rewritten. */
function receivedTime(object) {
  return object.customMetadata?.receivedAt ?? new Date(object.uploaded).toISOString();
}

async function readJsonObject(env, key) {
  let object;
  try {
    object = await env.ARTIFACTS.get(key);
  } catch {
    return null;
  }
  return object ? parseJsonObject(object) : null;
}

async function parseJsonObject(object) {
  try {
    requirePublicObject(object);
  } catch (error) {
    await object.body?.cancel().catch(() => {});
    throw error;
  }
  if (!Number.isSafeInteger(object.size) || object.size < 0 || object.size > MAX_PUBLISH_META_BYTES) {
    await object.body?.cancel().catch(() => {});
    return null;
  }
  if (!object.body) {
    return null;
  }
  const reader = object.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let complete = false;
  let text;
  try {
    text = "";
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        complete = true;
        break;
      }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_PUBLISH_META_BYTES || bytes > object.size) {
        return null;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    if (bytes !== object.size) {
      return null;
    }
  } catch {
    return null;
  } finally {
    if (!complete) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
  let metadata;
  try {
    metadata = JSON.parse(text);
  } catch {
    // A malformed object is treated as absent: serving half a document would
    // be worse than reporting the version as missing.
    return null;
  }
  if (!permitsPublicVisibility(metadata)
      || (metadata.package !== undefined && !permitsPublicVisibility(metadata.package))) {
    throw new NonPublicObjectError();
  }
  return metadata;
}

/**
 * Accept one publish and write it to R2.
 *
 * Returns `{ status, body }` for the caller to serialize. Every refusal is a
 * typed problem, and nothing is written until the bytes have been hashed and
 * the version has been shown not to exist.
 */
export async function handleEdgePublish(request, env, route, now = () => new Date()) {
  if (!edgePublishEnabled(env)) {
    return {
      status: 503,
      body: {
        error: "registry_origin_unavailable",
        detail: "registry writes require the zed-api-server origin",
      },
    };
  }
  const principal = await authenticate(request, env);
  const refusal = await refuseUpload(principal, env, route.org);
  if (refusal) return refusal;

  // Reject invalid declarations before reading, then enforce that declaration
  // against actual streamed bytes before handing each chunk to the parser.
  const rawLength = request.headers.get("content-length");
  const declaredLength = Number(rawLength);
  if (rawLength === null || !/^(0|[1-9][0-9]*)$/.test(rawLength)
      || !Number.isSafeInteger(declaredLength)) {
    return {
      status: 411,
      body: { error: "length_required", detail: "edge publishing requires Content-Length" },
    };
  }
  if (declaredLength > MAX_PUBLISH_ARTIFACT_BYTES + MAX_PUBLISH_META_BYTES) {
    return {
      status: 413,
      body: { error: "artifact_too_large", detail: "publish exceeds the edge size limit" },
    };
  }

  const contentType = request.headers.get("content-type") || "";
  if (!/^multipart\/form-data\s*;/i.test(contentType)) {
    if (request.body) {
      await request.body.cancel().catch(() => {});
    }
    return {
      status: 400,
      body: { error: "invalid_publish_body", detail: "body is not multipart/form-data" },
    };
  }

  let receivedBytes = 0;
  let exceededLength = false;
  const transferAbort = new AbortController();
  let transfer = Promise.resolve();
  let form;
  try {
    const limiter = new TransformStream({
      transform(chunk, controller) {
        receivedBytes += chunk.byteLength;
        if (receivedBytes > declaredLength) {
          exceededLength = true;
          controller.error(new Error("publish body exceeds declared length"));
          return;
        }
        controller.enqueue(chunk);
      },
    });
    if (request.body) {
      // Observe pipe completion so cancellation has reached the upload source
      // before returning a rejection. Parser failures must not leave a pump.
      transfer = request.body.pipeTo(limiter.writable, { signal: transferAbort.signal }).catch(() => {});
    }
    form = await new Response(request.body ? limiter.readable : null, {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    if (exceededLength) {
      return {
        status: 413,
        body: { error: "artifact_too_large", detail: "publish body exceeds declared length" },
      };
    }
    return {
      status: 400,
      body: { error: "invalid_publish_body", detail: "body is not multipart/form-data" },
    };
  } finally {
    transferAbort.abort();
    await transfer;
  }
  if (receivedBytes !== declaredLength) {
    return {
      status: 400,
      body: { error: "publish_length_mismatch", detail: "publish body does not match Content-Length" },
    };
  }

  // Exactly one metadata part and one artifact part. Never let parser-specific
  // first/last-field behavior decide which visibility or digest is admitted.
  const fields = [...form.keys()];
  if (fields.length !== 2
      || form.getAll(PUBLISH_META_FIELD).length !== 1
      || form.getAll(PUBLISH_ARTIFACT_FIELD).length !== 1) {
    return {
      status: 400,
      body: { error: "invalid_publish_body", detail: "expected exactly one meta and one artifact part" },
    };
  }

  const rawMeta = form.get(PUBLISH_META_FIELD);
  const artifact = form.get(PUBLISH_ARTIFACT_FIELD);
  if (typeof rawMeta !== "string" || !artifact || typeof artifact === "string") {
    return {
      status: 400,
      body: {
        error: "invalid_publish_body",
        detail: `expected a ${PUBLISH_META_FIELD} field and an ${PUBLISH_ARTIFACT_FIELD} file`,
      },
    };
  }
  if (new TextEncoder().encode(rawMeta).byteLength > MAX_PUBLISH_META_BYTES) {
    return { status: 413, body: { error: "invalid_publish_meta", detail: "meta part is too large" } };
  }

  let meta;
  try {
    meta = JSON.parse(rawMeta);
  } catch {
    return { status: 400, body: { error: "invalid_publish_meta", detail: "meta part is not JSON" } };
  }
  const invalid = validatePublishMeta(meta, route);
  if (invalid) {
    return { status: invalid.status, body: { error: invalid.code, detail: invalid.detail } };
  }

  if (artifact.size === 0) {
    return { status: 422, body: { error: "empty_artifact", detail: "artifact part is empty" } };
  }
  if (artifact.size > MAX_PUBLISH_ARTIFACT_BYTES) {
    return {
      status: 413,
      body: { error: "artifact_too_large", detail: "artifact exceeds the edge size limit" },
    };
  }
  return storeVersion(principal, env, route, meta, new Uint8Array(await artifact.arrayBuffer()), { now });
}

/** Why this archive cannot be published as this package, or null. */
export function archiveProblem(bytes, route) {
  return manifestProblem(bytes, packageName(route.org, route.name), route.version);
}

/**
 * Store one version whose `meta` has passed `validatePublishMeta`, for
 * somebody whom `refuseUpload` let through. `checked` names what in `meta` we
 * found out ourselves.
 */
export async function storeVersion(principal, env, route, meta, bytes, { now = () => new Date(), checked = [] } = {}) {
  // Recompute rather than trust: the declared digest is what consumers pin,
  // so it has to describe the bytes that were actually stored.
  const digest = await sha256Hex(bytes);
  if (digest !== meta.sha256) {
    return {
      status: 422,
      body: { error: "artifact_digest_mismatch", detail: "artifact does not match meta.sha256" },
    };
  }
  if (meta.size !== bytes.byteLength) {
    return {
      status: 422,
      body: { error: "artifact_size_mismatch", detail: "artifact does not match meta.size" },
    };
  }

  const versionKey = versionMetadataKey(route.org, route.name, route.version);
  const objectKey = artifactKey(digest, meta.format);
  if (!versionKey || !objectKey) {
    return { status: 400, body: { error: "invalid_publish_target", detail: "unroutable coordinates" } };
  }

  const receivedAt = now().toISOString();
  const cdnBase = env.CDN_PUBLIC_URL || "https://cdn.zpkg.net";

  // How this version got here. R2 keeps it beside the document, so the
  // database can be rebuilt from the bucket.
  let record = { receivedAt, repoCheck: "operator" };
  // Refused before anything is stored. Otherwise repeating an old version with
  // new bytes each time would fill the bucket with files nobody counts.
  const isNew = !(await env.ARTIFACTS.head(versionKey));
  const moved = env.DB && isNew && (await refuseMoved(env, route));
  if (moved) return moved;
  const upload = [env.DB, principal.userId, route.org, route.name, bytes.byteLength];
  const isLimited = env.DB && isNew && !principal.operator;
  if (isLimited) {
    const scope = (await hasVersions(env.DB, route)) ? "packages:publish" : "packages:create";
    if (!principal.scopes.includes(scope)) return refuseScope(scope);
  }
  // Asked before the scan, which takes much longer, and before looking at the
  // repository, which uses up our quota there.
  const reached = isLimited && (await reachedLimit(...upload));
  if (reached) return overLimit(reached);

  // A version that exists is refused below, whatever is in this archive.
  const scan = isNew ? await scanArchive(bytes, route) : { problem: null, findings: [] };
  if (scan.problem) return { status: 422, body: { error: "invalid_artifact", detail: scan.problem } };
  const leak = refusalOf(scan);
  if (leak) return { status: 422, body: { error: "secret_in_package", detail: leak } };
  const dependencies = ownDependencies(scan.dependencies ?? {});
  if (Object.keys(dependencies).length > MAX_DEPENDENCIES) {
    return { status: 422, body: { error: "too_many_dependencies", detail: `a package may have at most ${MAX_DEPENDENCIES} dependencies` } };
  }

  let isSigned = false;
  if (env.DB) {
    // After `receivedAt`, so that whatever passes without a signature is older
    // than the first key. `zed` counts on that.
    const keys = isNew ? await orgKeys(env.DB, route.org) : [];
    const unsigned = await signatureProblem(keys, route.org, packageLevels(route.name), meta);
    if (unsigned) return refusal(unsigned.error, unsigned.detail);
    isSigned = keys.some(({ state }) => state === "active");
    const circular = isNew && (await refuseCircles(env, route, dependencies));
    if (circular) return circular;
    const org = await orgId(env.DB, route.org);
    const repository = await checkRepository(principal, env, org, route.org, meta);
    if (repository.refusal) return repository.refusal;
    record = {
      receivedAt,
      repoCheck: repository.check,
      ...(repository.repoId !== null && { repoId: String(repository.repoId) }),
      ...(!principal.operator && { userId: principal.userId }),
      // Publishing on the website takes no token.
      ...(principal.tokenId && { tokenId: principal.tokenId }),
    };
    const full = isLimited && (await countUpload(...upload));
    if (full) return overLimit(full);
    const holder = await reservePackage(env.DB, principal, route.org, route.name);
    if (holder !== null) {
      return {
        status: 409,
        body: { error: "name_taken", detail: `the official spelling is ${holder}` },
      };
    }
    // Read it again: the operator's first publish to an org creates it.
    record.orgId = org ?? (await orgId(env.DB, route.org));
  }

  if (!isNew) return alreadyPublished(env, route, versionKey, digest);

  const versionMetadata = buildVersionMetadata({
    route,
    meta,
    sha256: digest,
    size: bytes.byteLength,
    cdnBase,
    receivedAt,
    orgId: record.orgId,
    repoCheck: record.repoCheck,
    checked: isSigned ? [...checked, "signatures"] : checked,
    dependencies,
  });

  // Nobody could read a larger one again. Withdrawing it writes a little more.
  const document = JSON.stringify(versionMetadata);
  if (new TextEncoder().encode(document).byteLength > MAX_PUBLISH_META_BYTES - 1024) {
    return { status: 413, body: { error: "invalid_publish_meta", detail: "the signatures, mirrors and dependencies take more than 1 MiB together" } };
  }

  // The artifact is written first: a version document that points at absent
  // bytes would advertise an install that cannot complete. The key is the
  // digest, so a concurrent or repeated write stores identical bytes and an
  // abandoned one is unreferenced garbage, never a wrong answer.
  await env.ARTIFACTS.put(objectKey, bytes, {
    customMetadata: { visibility: "public" },
    httpMetadata: {
      contentType: objectKey.endsWith(".zip") ? "application/zip" : "application/gzip",
      cacheControl: "public, max-age=31536000, immutable",
    },
  });

  const refused = await underLock(env, route.org, async () => {
    if (env.DB && !principal.operator && !(await stillMayPublish(env.DB, principal, route.org, record.orgId))) {
      return changedHands(route.org);
    }
    // It may have moved during the upload too. A move takes this lock alone.
    const moved = env.DB && (await refuseMoved(env, route));
    if (moved) return moved;
    // The claim. `If-None-Match: *` makes this one create-if-absent operation in
    // R2, so exactly one of any number of concurrent publishes establishes the
    // version. `put` answers null when the precondition fails.
    const claimed = await env.ARTIFACTS.put(versionKey, document, {
      customMetadata: { ...record, visibility: "public" },
      httpMetadata: { contentType: "application/json" },
      onlyIf: new Headers({ "If-None-Match": "*" }),
    });
    // Somebody stored it a moment ago, or this did and the answer was lost.
    if (claimed === null) return alreadyPublished(env, route, versionKey, digest, { isRepair: false });
    if (!env.DB || (await recordVersion(env.DB, route, versionMetadata, record))) return null;
    // This publish lost the lock while it waited for R2. The claim above shows
    // that the document is its own, so nobody else's is deleted.
    // If D1 fails here instead of answering, the document stays, because it may
    // have been recorded. After a handover its number then cannot be used.
    await env.ARTIFACTS.delete(versionKey);
    return (await refuseMoved(env, route)) ?? changedHands(route.org);
  });
  if (refused) return refused;

  // The version exists now. Without this row the scanner Worker scans it.
  if (env.DB) await saveScan(env.DB, route, scan).catch((error) => console.error("could not save a scan", error));

  // GitHub Packages is a second home for the same bytes, so the package
  // survives losing the bucket. It runs only inside this already-authenticated
  // publish, and never fails one: R2 holds the authoritative copy, and a
  // mirror that is temporarily behind is not a reason to reject a version the
  // registry has already accepted.
  //
  // Only for the operator. A zpkg org can have the name of a GitHub account
  // that belongs to somebody else, and our token may be able to write there.
  const ghcr = principal.operator
    ? await mirrorToGhcr({ env, route, bytes, digest })
    : { ok: false, reason: "not_allowed" };

  return {
    status: 201,
    ghcr,
    body: {
      org: route.org,
      ...packageLevels(route.name),
      version: route.version,
      sha256: digest,
    },
  };
}

const changedHands = (org) => ({
  status: 403,
  body: { error: "not_an_org_member", detail: `${org} changed hands, or this token was revoked, in the meantime` },
});

/** A package that moved takes no new versions under its old name. */
async function refuseMoved(env, { org, name }) {
  const to = await movedTo(env.DB, org, name);
  return to && {
    status: 409,
    body: { error: "package_moved", detail: `${packageName(org, name)} has moved to ${to.name}. Publish new versions under that name` },
  };
}

/** Do `work` while the org cannot change hands. Without accounts, no org ever does. */
async function underLock(env, org, work) {
  const result = env.DB ? await withOrgLock(env, org, "shared", work) : await work();
  return result !== BUSY ? result : {
    status: 503,
    retryAfter: 30,
    body: { error: "org_busy", detail: `${org} is changing hands right now. Try again in a minute` },
  };
}

/** "90 minutes", or "2 hours". Rounded up, so that waiting this long is enough. */
function duration(seconds) {
  const [size, unit] = [[86400, "day"], [3600, "hour"], [60, "minute"]].find(([one]) => seconds >= 2 * one || seconds === one) ?? [60, "minute"];
  const count = Math.ceil(seconds / size);
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function overLimit({ limit, most, seconds, wait }) {
  const what = { versions: `${most} versions`, packages: `${most} new packages`, bytes: `${most / 1024 ** 3} GiB` }[limit];
  return {
    status: 429,
    retryAfter: wait,
    body: {
      error: { versions: "version_limit", packages: "package_limit", bytes: "daily_limit" }[limit],
      detail: `one account may publish ${what} in ${duration(seconds)}. Try again in ${duration(wait)}`,
    },
  };
}

async function alreadyPublished(env, route, versionKey, digest, { isRepair = true } = {}) {
  // An earlier attempt may have claimed the version and then failed to
  // record it. Repeating the same publish repairs that.
  if (env.DB) {
    const object = await env.ARTIFACTS.get(versionKey);
    const existing = object && (await parseJsonObject(object));
    if (existing?.sha256 === digest) {
      await recordVersion(env.DB, route, existing, { ...object.customMetadata, receivedAt: receivedTime(object) }, { isRepair });
    }
  }
  return {
    status: 409,
    body: {
      error: "version_already_published",
      detail: "this version already exists and versions are immutable",
    },
  };
}

async function mirrorToGhcr({ env, route, bytes, digest }) {
  if (!env.GITHUB_PACKAGES_TOKEN) return { ok: false, reason: "not_configured" };
  const repository = ghcrRepositoryPath(route.org, route.name);
  if (!repository) return { ok: false, reason: "invalid_target" };
  try {
    return await pushArtifactToGhcr({
      repository,
      reference: route.version,
      bytes,
      digest,
      token: env.GITHUB_PACKAGES_TOKEN,
    });
  } catch {
    return { ok: false, reason: "mirror_failed" };
  }
}

/**
 * Hide a version from resolution, or restore it. The version document changes
 * only its `yanked` flag, so existing lockfiles keep installing the same bytes.
 */
export async function handleEdgeYank(request, env, route) {
  const principal = await authenticate(request, env);
  // Refuses before it reads the body, and `setYanked` checks again.
  const refusal = await refuseWrite(principal, env, route.org, ["packages:modify"]);
  if (refusal) return refusal;
  const body = await request.json().catch(() => null);
  return setYanked(principal, env, route, body?.yanked);
}

/** Withdraw or restore a version for someone who may write to its org. */
export const setYanked = (principal, env, route, yanked) => underLock(env, route.org, () => changeYanked(principal, env, route, yanked));

async function changeYanked(principal, env, route, yanked) {
  // Read before the permission, so that a handover after either one shows.
  const holder = env.DB ? await orgId(env.DB, route.org) : null;
  const refusal = await refuseWrite(principal, env, route.org, ["packages:modify"]);
  if (refusal) return refusal;
  if (typeof yanked !== "boolean") {
    return { status: 400, body: { error: "invalid_yank", detail: "expected { \"yanked\": true | false }" } };
  }
  const key = versionMetadataKey(route.org, route.name, route.version);
  const object = key && (await env.ARTIFACTS.get(key));
  const metadata = object && (await parseJsonObject(object));
  // A version that was taken down stays down, even while its file is still there.
  if (!metadata || (env.DB && (await wasRemoved(env.DB, route)))) {
    return { status: 404, body: { error: "not_found", detail: "no such version" } };
  }
  // Withdrawing always works. Restoring makes a version available like publishing does.
  if (env.DB && !yanked && metadata.yanked) {
    const circular = await refuseCircles(env, route, metadata.dependencies ?? (await archivedDependencies(env, route, metadata)));
    if (circular) return circular;
  }
  const kept = { ...object.customMetadata, receivedAt: receivedTime(object), visibility: "public" };
  /** Only if nobody changed the document since. Null if somebody did. */
  const replace = (etag, document, customMetadata) =>
    env.ARTIFACTS.put(key, JSON.stringify(document), {
      customMetadata,
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagMatches: etag },
    });
  const changed = await replace(object.etag, { ...metadata, yanked }, { ...kept, yanked: String(yanked) });
  if (changed === null) {
    return {
      status: 503,
      retryAfter: 30,
      body: { error: "version_busy", detail: "somebody else changed this version at the same moment. Try again" },
    };
  }
  if (env.DB && !(await recordYank(env.DB, principal, route, yanked, holder))) {
    // The org changed hands while this had lost the lock, so put it back.
    await replace(changed.etag, metadata, kept);
    return changedHands(route.org);
  }
  return {
    status: 200,
    body: { org: route.org, ...packageLevels(route.name), version: route.version, yanked },
  };
}
