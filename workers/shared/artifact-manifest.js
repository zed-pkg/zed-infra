/**
 * May a package archive be published with the Atto manifest inside it?
 *
 * The Atto compilers take a package's name from that manifest, while everything
 * else takes it from the registry. An archive whose manifest has another name
 * would pass for that other package, so it is refused.
 *
 * A library, command or daemon also has to name exact versions, because what it
 * uses must not change without a new release of it. An app is the end of the
 * chain and is not a package for others. The rules are in atto-spec,
 * `package-dependencies-v1`. `zed publish` checks them too, but anybody can send
 * us an archive without it, and a checksum or a signature says only that the
 * archive is the one somebody sent. `atto-published-manifests-v1.json` has the
 * cases that both are tested with.
 *
 * The archive is read as strictly as the installers read it: anything that
 * they and this file could understand differently is refused as well.
 */
import { Readable } from "node:stream";
import { createGunzip, inflateRawSync } from "node:zlib";

import { parse } from "../node_modules/smol-toml/dist/index.js";
import { parsePackageName } from "./package-segment.js";

const LEGACY = ".ores.pkg.toml";
/** `zed` installs by this one. Every package has it, also one with an Atto manifest. */
const ZED = ".zpkg.toml";
/** The manifests of what can be published, with the kind that each stands for. */
const KINDS = new Map([[".atto.pkg.toml", "library"], [".atto.cli.toml", "cli"], [".atto.daemon.toml", "daemon"], [LEGACY, "library"]]);
const APPS = new Set([".atto.toml", ".atto.app.toml"]);
const DEPENDENCY_FIELDS = new Set(["version", "path", "source", "npm"]);
const EXACT = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const LEVEL = "[a-z0-9][a-z0-9_-]{0,63}";
/** Other registries may have dots in a name. Such a part is in quotes. */
const PART = `(${LEVEL}|'${LEVEL}(\\.${LEVEL})+')`;
const FOREIGN_NAME = new RegExp(`^@${PART}\\.${PART}\\.${PART}$`);
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const BLOCK = 512;
const SLICE = 64 * 1024;
/** How much of one file `look` gets to see. */
export const MAX_LOOK_BYTES = 2 * 1024 * 1024;
/** Times and a long path. Others would only be a chance to be misread. */
const PAX_KEYS = new Set(["path", "mtime", "atime", "ctime"]);

const SECOND = "the archive has more than one Atto manifest at its root";

class Refused extends Error {}

/** Null when the archive may be published as this package, or what is wrong. */
export async function manifestProblem(bytes, fullName, version) {
  return (await readManifest(bytes, fullName, version)).problem;
}

/**
 * `{ problem }` as above, and without one the `dependencies` that installers
 * and compilers find in the archive. `=1.4.2` means that version only.
 *
 * `look`, if given, sees every file on the way as `{ path, size, data }`. `data`
 * holds only until `look` returns, and at most the first `MAX_LOOK_BYTES`. It is
 * null for a file of a zip that is larger or cannot be unpacked. When `look`
 * returns false it has seen enough, and nothing more is unpacked for it. What it
 * sees is what the check reads, so the two cannot disagree about an archive.
 */
export async function readManifest(bytes, fullName, version, look = null) {
  try {
    const dependencies = {};
    // Installers go by the first bytes and not by the declared format.
    const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
    for (const found of zip ? zipManifests(bytes, look) : await tarManifests(bytes, look)) {
      Object.assign(dependencies, found.file === ZED ? zedDependencies(found.bytes) : check(found, fullName, version));
    }
    return { problem: null, dependencies };
  } catch (error) {
    return { problem: error instanceof Refused ? error.message : "the archive cannot be read" };
  }
}

const isTable = (value) => typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

/** An installer cannot read a broken one either, so that is not for us to refuse. */
function zedDependencies(bytes) {
  try {
    const { dependencies } = parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return isTable(dependencies) ? dependencies : {};
  } catch {
    return {};
  }
}

function check({ file, bytes }, fullName, version) {
  let document;
  try {
    document = parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Refused("the Atto manifest in the archive is not valid TOML");
  }
  checkName(document, fullName);
  // Old packages have this one, from before there were rules for the rest.
  if (file === LEGACY) return;

  const about = document.package ?? document.project;
  if (!isTable(about)) throw new Refused(`${file} has no [package] table`);
  if (about.name === undefined) throw new Refused(`${file} needs a name under [package]`);
  if (about.version !== undefined && typeof about.version !== "string") throw new Refused(`${file}: the version has to be a string`);
  if (about.version !== undefined && about.version !== version) {
    throw new Refused(`${file} has the version ${about.version}, not ${version}`);
  }
  const kind = KINDS.get(file);
  if (about.kind !== undefined && about.kind !== kind) throw new Refused(`${file} has to be of the kind "${kind}", or not name a kind`);
  if (kind === "library" && document.overrides !== undefined && !(isTable(document.overrides) && Object.keys(document.overrides).length === 0)) {
    throw new Refused(`${file} cannot have [overrides]; only the app, command or daemon that uses it decides`);
  }
  return checkDependencies(file, document.dependencies ?? {}, fullName);
}

function checkDependencies(file, dependencies, fullName) {
  if (!isTable(dependencies)) throw new Refused(`${file}: [dependencies] has to be a table`);
  const own = {};
  for (const [name, value] of Object.entries(dependencies)) {
    const wanted = isTable(value) ? value : { version: value };
    const unknown = Object.keys(wanted).find((field) => !DEPENDENCY_FIELDS.has(field));
    if (unknown !== undefined) throw new Refused(`${file}: the dependency ${name} has the unknown field ${unknown}`);
    const odd = Object.keys(wanted).find((field) => field !== "version" && typeof wanted[field] !== "string");
    if (odd !== undefined) throw new Refused(`${file}: ${odd} of the dependency ${name} has to be a string`);
    const known = (wanted.source ?? "zed") === "zed" ? parsePackageName(name) !== null : FOREIGN_NAME.test(name);
    if (!known) throw new Refused(`${file}: ${name} is not a package name; write @org.project.package, or com.example.project.package for a domain`);
    if (name === fullName) throw new Refused(`${file}: a package cannot depend on itself`);
    if (typeof wanted.version !== "string" || !EXACT.test(wanted.version)) {
      throw new Refused(`${file}: ${name} needs an exact version such as "1.4.2"; only an app may use a range or a path alone`);
    }
    if ((wanted.source ?? "zed") === "zed") own[name] = `=${wanted.version}`;
  }
  return own;
}

function checkName(document, fullName) {
  for (const table of ["package", "project"]) {
    const name = document[table]?.name;
    if (name === undefined) continue;
    // Older two-level packages have a plain name there.
    const plain = typeof name === "string" && /^[^@./'"]+$/.test(name) && fullName.includes("/");
    if (name !== fullName && !plain) {
      throw new Refused("the Atto manifest in the archive has the name of another package");
    }
  }
}

/**
 * Which manifest of the package this path is, or null. The path counts as
 * an installer on any system sees it, in lower case.
 */
function manifestAt(path) {
  const parts = path.split(/[/\\]/).filter((part) => part !== "" && part !== ".");
  const [root, file, more] = parts.join("/").toUpperCase().toLowerCase().split("/");
  if (root !== "pkg" || more !== undefined) return null;
  if (APPS.has(file)) {
    throw new Refused(`an app cannot be published, and the archive has ${file}; only a library (.atto.pkg.toml), command or daemon can`);
  }
  return KINDS.has(file) || file === ZED ? file : null;
}

/**
 * The unpacked bytes, piece by piece. A DecompressionStream would unpack all of
 * its input at once, whether or not anybody has read what came before.
 */
function unpacked(bytes) {
  function* slices() {
    for (let at = 0; at < bytes.byteLength; at += SLICE) yield bytes.subarray(at, at + SLICE);
  }
  const source = Readable.from(slices());
  const gunzip = createGunzip();
  source.on("error", (error) => gunzip.destroy(error));
  gunzip.on("close", () => source.destroy());
  return source.pipe(gunzip);
}

async function tarManifests(bytes, look) {
  const reader = new Blocks(unpacked(bytes));
  const found = [];
  let longName = null;
  try {
    for (let entries = 0; ; ) {
      const header = await reader.take(BLOCK);
      if (header === null) break;
      if (header.every((byte) => byte === 0)) continue;
      entries += 1;
      if (entries > MAX_ENTRIES) throw new Refused("the archive has too many files");
      const size = tarSize(header);
      const type = String.fromCharCode(header[156]);
      const padded = Math.ceil(size / BLOCK) * BLOCK;
      if (type === "L" || type === "x") {
        if (size > MAX_MANIFEST_BYTES) throw new Refused("the archive has a file name that is too long");
        const data = await reader.exactly(padded);
        const name = type === "L" ? cString(data.subarray(0, size)) : paxPath(data.subarray(0, size));
        if (name !== null) {
          if (longName !== null) throw new Refused("the archive names one file twice");
          longName = name;
        }
        continue;
      }
      if (!["0", "\0", "5"].includes(type)) {
        throw new Refused("the archive has something other than files and folders");
      }
      const path = longName ?? tarPath(header);
      longName = null;
      const file = type === "5" ? null : manifestAt(path);
      if (file !== null) {
        if (file !== ZED && found.some((other) => other.file !== ZED)) throw new Refused(SECOND);
        if (size > MAX_MANIFEST_BYTES) throw new Refused("the manifest is larger than 1 MiB");
        found.push({ file, bytes: (await reader.exactly(padded)).slice(0, size) });
        look?.({ path, size, data: found.at(-1).bytes });
      } else if (look && type !== "5") {
        const seen = Math.min(size, MAX_LOOK_BYTES);
        if (look({ path, size, data: await reader.exactly(seen) }) === false) look = null;
        await reader.skip(padded - seen);
      } else {
        await reader.skip(padded);
      }
    }
  } finally {
    reader.cancel();
  }
  return found;
}

function tarSize(header) {
  const text = cString(header.subarray(124, 136)).trim();
  if (!/^[0-7]{1,12}$/.test(text)) throw new Refused("the archive has a file without a clear size");
  return Number.parseInt(text, 8);
}

function tarPath(header) {
  const name = cString(header.subarray(0, 100));
  // Only the POSIX format has a prefix; GNU keeps other things there.
  const posix = cString(header.subarray(257, 263)) === "ustar" && header[262] === 0;
  if (posix && (header[263] !== 0x30 || header[264] !== 0x30)) {
    throw new Refused("the archive has an unclear file header");
  }
  const prefix = posix ? cString(header.subarray(345, 500)) : "";
  return prefix === "" ? name : `${prefix}/${name}`;
}

/**
 * The path in a pax header. Some readers go by the stated length of a record
 * and others by its line end, so a record must mean the same to both.
 */
function paxPath(data) {
  const unclear = () => new Refused("the archive has an unclear file header");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    throw unclear();
  }
  if (!text.endsWith("\n") || text.includes("\0") || text.includes("\r")) throw unclear();
  const found = new Map();
  for (const line of text.slice(0, -1).split("\n")) {
    const record = /^([1-9][0-9]{0,6}) ([a-z]+)=(.+)$/.exec(line);
    if (!record || Number(record[1]) !== new TextEncoder().encode(line).byteLength + 1) throw unclear();
    if (!PAX_KEYS.has(record[2]) || found.has(record[2])) throw unclear();
    found.set(record[2], record[3]);
  }
  return found.get("path") ?? null;
}

function cString(bytes) {
  const end = bytes.indexOf(0);
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(end < 0 ? bytes : bytes.subarray(0, end));
}

/** Reads a stream in pieces of a given size, and never past the limit. */
class Blocks {
  constructor(source) {
    this.source = source;
    this.pieces = source[Symbol.asyncIterator]();
    this.chunk = new Uint8Array(0);
    this.total = 0;
  }

  async more() {
    const { done, value } = await this.pieces.next();
    if (done) return false;
    this.total += value.byteLength;
    if (this.total > MAX_UNPACKED_BYTES) throw new Refused("the archive unpacks to more than 512 MiB");
    this.chunk = value;
    return true;
  }

  /** The next `size` bytes, or null at the end of the stream. */
  async take(size) {
    if (this.chunk.byteLength >= size) {
      const piece = this.chunk.subarray(0, size);
      this.chunk = this.chunk.subarray(size);
      return piece;
    }
    const piece = new Uint8Array(size);
    let filled = 0;
    while (filled < size) {
      if (this.chunk.byteLength === 0 && !(await this.more())) {
        if (filled === 0) return null;
        throw new Refused("the archive is cut off");
      }
      const part = this.chunk.subarray(0, size - filled);
      piece.set(part, filled);
      filled += part.byteLength;
      this.chunk = this.chunk.subarray(part.byteLength);
    }
    return piece;
  }

  async exactly(size) {
    if (size === 0) return new Uint8Array(0);
    const piece = await this.take(size);
    if (piece === null) throw new Refused("the archive is cut off");
    return piece;
  }

  async skip(size) {
    while (size > 0) {
      if (this.chunk.byteLength === 0 && !(await this.more())) throw new Refused("the archive is cut off");
      const part = Math.min(size, this.chunk.byteLength);
      this.chunk = this.chunk.subarray(part);
      size -= part;
    }
  }

  cancel() {
    this.source.on("error", () => {});
    this.source.destroy();
  }
}

/**
 * Only the plain form that `zed` writes: one list of files at the very end,
 * and no comment, second list or 64-bit part that could hide another.
 */
function zipManifests(bytes, look) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  const unclear = () => new Refused("the archive is not a plain zip file");
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50 || view.getUint16(end + 20, true) !== 0) throw unclear();
  const count = view.getUint16(end + 10, true);
  const start = view.getUint32(end + 16, true);
  if (view.getUint32(end + 4, true) !== 0 || view.getUint16(end + 8, true) !== count) throw unclear();
  if (count === 0xffff || start + view.getUint32(end + 12, true) !== end) throw unclear();

  const found = [];
  let at = start;
  for (let entry = 0; entry < count; entry += 1) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) throw unclear();
    const method = view.getUint16(at + 10, true);
    const packed = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const next = at + 46 + nameLength + extraLength + view.getUint16(at + 32, true);
    if (next > end) throw unclear();
    // The extra part can hold a second file name.
    if (extraLength !== 0) throw unclear();
    const path = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(at + 46, at + 46 + nameLength));
    if (path.includes("\0")) throw unclear();
    const file = manifestAt(path);
    const content = () => {
      const local = view.getUint32(at + 42, true);
      if (local + 30 > start || view.getUint32(local, true) !== 0x04034b50) throw unclear();
      const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      if (from + packed > start) throw unclear();
      return bytes.subarray(from, from + packed);
    };
    if (file !== null) {
      if (file !== ZED && found.some((other) => other.file !== ZED)) throw new Refused(SECOND);
      found.push({ file, bytes: zipEntry(content(), method) });
      look?.({ path, size: found.at(-1).bytes.byteLength, data: found.at(-1).bytes });
    } else if (look && !path.endsWith("/")) {
      if (look({ path, size: view.getUint32(at + 24, true), data: zipPreview(content, method) }) === false) look = null;
    }
    at = next;
  }
  if (at !== end) throw unclear();
  return found;
}

/** A file that is not a manifest was never a reason to refuse an archive, so what cannot be read is null. */
function zipPreview(content, method) {
  try {
    const data = content();
    if (method === 8) return new Uint8Array(inflateRawSync(data, { maxOutputLength: MAX_LOOK_BYTES }));
    return method === 0 && data.byteLength <= MAX_LOOK_BYTES ? data : null;
  } catch {
    return null;
  }
}

function zipEntry(data, method) {
  const tooLarge = "the manifest is larger than 1 MiB";
  if (method === 0) {
    if (data.byteLength > MAX_MANIFEST_BYTES) throw new Refused(tooLarge);
    return data;
  }
  if (method !== 8) throw new Refused("the archive is packed in an unknown way");
  try {
    return new Uint8Array(inflateRawSync(data, { maxOutputLength: MAX_MANIFEST_BYTES }));
  } catch (error) {
    throw error?.code === "ERR_BUFFER_TOO_LARGE" ? new Refused(tooLarge) : error;
  }
}
