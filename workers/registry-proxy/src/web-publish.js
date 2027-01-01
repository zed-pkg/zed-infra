/**
 * Publishing from a form on app.zpkg.net: an uploaded file, a tag of a public
 * repository, or the address of a file.
 *
 * The same rules hold as for `zed publish`, by the same code: the person
 * belongs to the org, and the repository names it. Here we also pack the files
 * ourselves, so the checksum is always of what we have made and looked through.
 */

import { parse, stringify } from "../../node_modules/smol-toml/dist/index.js";
import { BadArchive, isPacked, isZip, packFiles, readArchive, withoutTopFolder } from "../../shared/archive-files.js";
import { isPublished } from "../../shared/default-excludes.js";
import { archiveProblem, githubCredentials, refuseUpload, sha256Hex, storeVersion, validatePublishMeta, versionMetadataKey } from "../../shared/edge-publish.js";
import { isPublicUrl, resolveTag } from "../../shared/repo-control.js";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_FILE_BYTES + 64 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_MS = 20_000;
const MANIFEST = ".zpkg.toml";
/** What a form and a manifest can both say. */
const FACTS = ["org", "project", "name", "version"];

/** Ends the request with an answer for the person. */
class Refusal extends Error {
  constructor(status, error, detail) {
    super(detail);
    this.answer = { status, body: { error, detail } };
  }
}
const mistake = (detail) => new Refusal(422, "invalid_form", detail);

/** `{ status, body }`, as for a publish from the command line. */
export async function webPublish(request, env, userId) {
  try {
    return await publish(request, env, { userId, tokenOrg: null, scopes: ["upload"] });
  } catch (error) {
    if (error instanceof Refusal) return error.answer;
    if (error instanceof BadArchive) return { status: 422, body: { error: "invalid_artifact", detail: error.message } };
    console.error("web publish failed", error);
    return { status: 503, body: { error: "registry_unavailable", detail: "Something did not answer. Try again shortly." } };
  }
}

async function publish(request, env, principal) {
  const form = await readForm(request);
  const field = (name) => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  // Before we fetch or unpack anything for this person.
  const refused = await refuseUpload(principal, env, field("org"));
  if (refused) return refused;
  if (field("tag") === "") throw mistake("Give the Git tag of this version.");

  const source = { file: fromFile, tag: fromTag, url: fromUrl }[field("from")];
  if (!source) throw mistake("Choose where the code comes from.");
  const { bytes, format = "tar.gz", manifest, commit, mirrors } = await source({ form, field, env });
  const pkg = packageOf(field, manifest);
  const route = routeOf(pkg);
  if (!versionMetadataKey(route.org, route.name, route.version)) {
    throw mistake("A project and a name have lower-case letters, digits, - and _, and a version looks like 1.0.0.");
  }
  const meta = {
    manifest: { package: pkg },
    vcs_tag: field("tag"),
    ...(commit && { vcs_commit: commit }),
    sha256: await sha256Hex(bytes),
    size: bytes.byteLength,
    format,
    ...(mirrors && { mirrors }),
  };
  const invalid = validatePublishMeta(meta, route);
  if (invalid) throw new Refusal(invalid.status, invalid.code, invalid.detail);
  return storeVersion(principal, env, route, meta, bytes, { checked: commit ? ["vcs_tag", "vcs_commit"] : [] });
}

const routeOf = ({ org, project, name, version }) => ({ org, name: project ? `${project}.${name}` : name, version });

async function readForm(request) {
  const body = await readLimited(request.body, MAX_BODY_BYTES);
  try {
    return await new Response(body, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
  } catch {
    throw mistake("The form did not arrive complete. Send it again.");
  }
}

async function fromFile({ form, field }) {
  const file = form.get("file");
  if (!file || typeof file === "string" || file.size === 0) throw mistake("Choose a file.");
  if (file.size > MAX_FILE_BYTES) throw tooLarge();
  const bytes = new Uint8Array(await file.arrayBuffer());
  await checkSum(bytes, field("sha256"));
  return packed(bytes, field);
}

async function fromUrl({ field }) {
  if (field("sha256") === "") throw mistake("Give the SHA-256 of the file, so that we publish the one you mean.");
  const url = field("url");
  const bytes = await download(url);
  const sum = await checkSum(bytes, field("sha256"));
  const result = await packed(bytes, field);
  // An installer looks for `<base>/artifacts/<sha256>.<ending>`. Only a file
  // that we publish unchanged, from such an address, is a second source for it.
  const ending = `/artifacts/${sum}.${result.format}`;
  return result.bytes === bytes && url.endsWith(ending)
    ? { ...result, mirrors: [{ kind: "object-store", url: url.slice(0, -ending.length), serves: { artifacts: true, metadata: false, index: false } }] }
    : result;
}

async function fromTag({ field, env }) {
  const found = await resolveTag(field("repository"), field("tag"), { credentials: githubCredentials(env) });
  if (found === undefined) {
    throw mistake("Give a public repository such as https://github.com/acme/http or https://gitlab.com/acme/http. For other hosts, upload a file.");
  }
  if (found === null) throw mistake(`${field("repository")} has no tag ${field("tag")} that everybody can see.`);
  const expected = field("expected_commit").toLowerCase();
  if (expected && expected !== found.commit) {
    throw mistake("The tag does not match the expected commit. Check the full commit ID before publishing.");
  }
  const files = withoutTopFolder(readArchive(await download(found.archive)));
  const manifest = manifestOf(files);
  refuseOwnRules(files, manifest);
  const kept = files.filter(({ path }) => isPublished(path, { includeReadme: manifest?.publish?.include_readme === true }));
  return { ...(await pack(kept, manifest, field)), commit: found.commit };
}

/** These choose what goes into the package, and only `zed` knows how to follow them. */
function refuseOwnRules(files, manifest) {
  const own = [
    manifest?.publish?.exclude?.length > 0 && "`publish.exclude`",
    manifest?.install?.dir && "`install.dir`",
    ...[".zedignore", ".atto.pkg.toml", ".ores.pkg.toml"].map((name) => files.some(({ path }) => path === name) && `\`${name}\``),
  ].find(Boolean);
  if (own) throw mistake(`This repository decides with ${own} what belongs in the package. Publish it with \`zed publish\`, or upload what \`zed pack\` makes.`);
}

/** What `zed pack` made stays as it is, so that its checksum does. Everything else is packed again. */
async function packed(bytes, field) {
  const files = readArchive(bytes);
  const own = withoutTopFolder(files);
  const manifest = manifestOf(own);
  // Somebody may also have put a folder `pkg` into a zip by hand.
  if (isPacked(files) && (await archiveProblem(bytes, routeOf(packageOf(field, manifest)))) === null) {
    return { bytes, format: isZip(bytes) ? "zip" : "tar.gz", manifest };
  }
  return pack(own, manifest, field);
}

/** An archive without a manifest gets one from the form, because installers read it. */
async function pack(files, manifest, field) {
  if (manifest) return { bytes: await packFiles(files), format: "tar.gz", manifest };
  const text = stringify({ package: packageOf(field, null) });
  const made = { path: MANIFEST, data: new TextEncoder().encode(text), executable: false };
  return { bytes: await packFiles([...files, made]), format: "tar.gz", manifest: null };
}

function manifestOf(files) {
  const file = files.find(({ path }) => path === MANIFEST);
  if (!file) return null;
  let manifest;
  try {
    manifest = parse(new TextDecoder("utf-8", { fatal: true }).decode(file.data));
  } catch {
    throw mistake(`The ${MANIFEST} in the archive is not valid TOML.`);
  }
  if (Object.keys(manifest.targets ?? {}).length > 0) {
    throw mistake(`The ${MANIFEST} in the archive has [targets], so it makes several packages. Publish it with \`zed publish\`.`);
  }
  return manifest;
}

/** The manifest decides, and the form may only agree with it. Without a manifest the form decides. */
function packageOf(field, manifest) {
  const own = manifest?.package;
  if (manifest && (typeof own !== "object" || [own.org, own.name, own.version, own.repository?.url].some((value) => typeof value !== "string"))) {
    throw mistake(`The ${MANIFEST} in the archive needs org, name, version and repository under [package].`);
  }
  for (const fact of manifest ? FACTS : []) {
    if (field(fact) !== "" && field(fact) !== (own[fact] ?? "")) {
      throw mistake(`The form says ${fact} "${field(fact)}", and the ${MANIFEST} in the archive says "${own[fact] ?? ""}".`);
    }
  }
  if (manifest && field("repository") !== "" && plainUrl(field("repository")) !== plainUrl(own.repository.url)) {
    throw mistake(`The ${MANIFEST} in the archive names another repository: ${own.repository.url}`);
  }
  if (manifest) return field("description") === "" ? own : { ...own, description: field("description") };
  for (const fact of ["name", "version", "repository"]) {
    if (field(fact) === "") throw mistake(`Give the ${fact}. The archive has no ${MANIFEST} that says it.`);
  }
  return {
    org: field("org"),
    ...(field("project") !== "" && { project: field("project") }),
    name: field("name"),
    version: field("version"),
    ...(field("description") !== "" && { description: field("description").slice(0, 500) }),
    repository: { vcs: "git", url: field("repository") },
  };
}

const plainUrl = (url) => url.replace(/\/$/, "").replace(/\.git$/, "").toLowerCase();

async function checkSum(bytes, expected) {
  const sum = await sha256Hex(bytes);
  if (expected !== "" && expected.toLowerCase() !== sum) {
    throw new Refusal(422, "artifact_digest_mismatch", `The file has the SHA-256 ${sum}, and not the one you gave.`);
  }
  return sum;
}

const tooLarge = () => new Refusal(413, "artifact_too_large", "The file is larger than 10 MB. Use `zed publish` for it.");

/** Follows redirects itself, so that every address on the way is a public one. */
async function download(url) {
  const signal = AbortSignal.timeout(FETCH_MS);
  let next = url;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
    if (!next.startsWith("https://") || !isPublicUrl(next)) throw mistake("The address of the file has to be https, with a public host name.");
    let response;
    try {
      response = await fetch(next, { redirect: "manual", signal, headers: { "user-agent": "zpkg-registry" } });
    } catch {
      throw mistake(`${new URL(next).hostname} did not answer.`);
    }
    if (response.status === 200) return readLimited(response.body, MAX_FILE_BYTES);
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (![301, 302, 303, 307, 308].includes(response.status) || !location || !URL.canParse(location, next)) {
      throw mistake(`${new URL(next).hostname} answered ${response.status} instead of the file.`);
    }
    next = new URL(location, next).href;
  }
  throw mistake("The address of the file leads through too many others.");
}

async function readLimited(stream, limit) {
  const parts = [];
  let size = 0;
  for await (const part of stream ?? []) {
    size += part.byteLength;
    // Leaving the loop also stops the sender.
    if (size > limit) throw tooLarge();
    parts.push(part);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}
