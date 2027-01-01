/**
 * Reading somebody's .zip or .tar.gz, and writing it again the way `zed pack` does.
 *
 * artifact-manifest.js reads what we store, and refuses everything unusual.
 * This reads what other tools make, GitHub's downloads for example. So the
 * files are always packed again, and nobody gets an archive that could be read
 * in two ways.
 */
import { Readable } from "node:stream";
import { crc32, createGzip, gunzipSync, inflateRawSync } from "node:zlib";

/** A Worker has 128 MB. The files stay in memory once, and the packed archive twice. */
export const MAX_UNPACKED_BYTES = 32 * 1024 * 1024;
export const MAX_FILES = 10_000;
const ROOT = "pkg/";
const BLOCK = 512;
const MAX_NAME_BYTES = 4096;
/** What systems and version control leave behind. */
const JUNK = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|\._[^/]*)$|^(?:.*\/)?(?:\.git|\.hg|\.svn|__MACOSX)\//;

/** The message is for the person who sent the archive. */
export class BadArchive extends Error {}

export const isZip = (bytes) => bytes[0] === 0x50 && bytes[1] === 0x4b;
const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;

/** The files as `{ path, data, executable }`, with their paths as in the archive. Together they have at most `limit` bytes. */
export function readArchive(bytes, limit = MAX_UNPACKED_BYTES) {
  if (!isZip(bytes) && !isGzip(bytes)) throw new BadArchive("the file is neither a .zip nor a .tar.gz");
  const found = isZip(bytes) ? zipFiles(bytes, limit) : tarFiles(gunzip(bytes, limit), limit);
  const files = found.map((file) => ({ ...file, path: cleanPath(file.path) })).filter(({ path }) => !JUNK.test(path));
  if (files.length === 0) throw new BadArchive("the archive has no files");
  const paths = new Set(files.map(({ path }) => path));
  if (paths.size !== files.length) throw new BadArchive("the archive has two files with one name");
  for (const path of paths) {
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) {
      if (paths.has(path.slice(0, at))) throw new BadArchive(`${path.slice(0, at)} is a file and a folder in the archive`);
    }
  }
  return files;
}

/** Whether `zed pack` could have made this: everything is below `pkg/`. */
export const isPacked = (files) => files.every(({ path }) => path.startsWith(ROOT)) && files.some(({ path }) => path === `${ROOT}.zpkg.toml`);

/** Take the contents of the one folder that holds everything, such as `http-1.0.0/`. */
export function withoutTopFolder(files) {
  const top = files[0].path.split("/", 1)[0] + "/";
  return files.every(({ path }) => path.startsWith(top)) ? files.map((file) => ({ ...file, path: file.path.slice(top.length) })) : files;
}

/** The files as a .tar.gz with every path below `pkg/`. The same files always give the same bytes. */
export async function packFiles(files) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  function* blocks() {
    for (const { path, data, executable } of sorted) {
      const name = new TextEncoder().encode(ROOT + path);
      if (name.byteLength > 100) {
        yield tarHeader(new TextEncoder().encode("././@LongLink"), name.byteLength + 1, "L", 0o644);
        yield padded(name, 1);
      }
      yield tarHeader(name.subarray(0, 100), data.byteLength, "0", executable ? 0o755 : 0o644);
      if (data.byteLength > 0) yield data;
      if (data.byteLength % BLOCK > 0) yield new Uint8Array(BLOCK - (data.byteLength % BLOCK));
    }
    yield new Uint8Array(2 * BLOCK);
  }
  const parts = [];
  for await (const part of Readable.from(blocks()).pipe(createGzip())) parts.push(part);
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

/** With at least `extra` zero bytes after it, and up to a full block. */
function padded(bytes, extra) {
  const block = new Uint8Array(Math.ceil((bytes.byteLength + extra) / BLOCK) * BLOCK);
  block.set(bytes);
  return block;
}

/** In the GNU form, as the command line writes it: no time and no owner. */
function tarHeader(name, size, type, mode) {
  const header = new Uint8Array(BLOCK);
  const write = (text, at) => header.set(new TextEncoder().encode(text), at);
  const octal = (value, digits) => `${value.toString(8).padStart(digits, "0")}\0`;
  header.set(name, 0);
  write(octal(mode, 7), 100);
  write(octal(0, 7), 108);
  write(octal(0, 7), 116);
  write(octal(size, 11), 124);
  write(octal(0, 11), 136);
  write(" ".repeat(8), 148);
  write(type, 156);
  write("ustar  \0", 257);
  write(`${octal(header.reduce((sum, byte) => sum + byte, 0), 6)} `, 148);
  return header;
}

function cleanPath(path) {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  if (path.startsWith("/") || /[\\\p{Cc}]/u.test(path) || parts.length === 0 || parts.includes("..")) {
    throw new BadArchive(`the archive has a file with the unsafe name ${JSON.stringify(path.slice(0, 100))}`);
  }
  return parts.join("/");
}

const text = (bytes) => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new BadArchive("the archive has a file name that is not UTF-8");
  }
};

const tooLarge = (limit) => new BadArchive(`the archive unpacks to more than ${limit / 1024 / 1024} MB; use \`zed publish\` for it`);
const tooMany = () => new BadArchive(`the archive has more than ${MAX_FILES} files; use \`zed publish\` for it`);
const cutOff = () => new BadArchive("the archive is damaged or cut off");
const notPlain = (path) => new BadArchive(`${path} is a link or a special file, and packages can hold only ordinary files`);

/** Room for the headers too, so that the limit for files is the one that people meet. */
function gunzip(bytes, limit) {
  try {
    return gunzipSync(bytes, { maxOutputLength: limit + 8 * 1024 * 1024 });
  } catch (error) {
    throw error?.code === "ERR_BUFFER_TOO_LARGE" ? tooLarge(limit) : cutOff();
  }
}

function tarFiles(tar, limit) {
  const files = [];
  let longName = null;
  let total = 0;
  for (let at = 0; at + BLOCK <= tar.byteLength; ) {
    const header = tar.subarray(at, at + BLOCK);
    at += BLOCK;
    if (header.every((byte) => byte === 0)) continue;
    const size = tarNumber(header, 124, 12);
    if (checksum(header) !== tarNumber(header, 148, 8) || at + size > tar.byteLength) throw cutOff();
    const data = tar.subarray(at, at + size);
    at += Math.ceil(size / BLOCK) * BLOCK;
    const type = String.fromCharCode(header[156]);
    // Facts about the whole archive, such as GitHub's commit. None about a file.
    if (type === "g") continue;
    if (type === "L" || type === "x") {
      if (type === "L") longName = untilZero(data);
      else longName = paxPath(data) ?? longName;
      continue;
    }
    const path = longName ?? shortName(header);
    longName = null;
    if (type === "5") continue;
    if (type !== "0" && type !== "\0") throw notPlain(path);
    total += size;
    if (total > limit) throw tooLarge(limit);
    if (files.length >= MAX_FILES) throw tooMany();
    files.push({ path, data, executable: (tarNumber(header, 100, 8) & 0o111) !== 0 });
  }
  return files;
}

function tarNumber(header, at, length) {
  const digits = new TextDecoder("latin1").decode(header.subarray(at, at + length)).replace(/[\0 ]+$/, "").trim();
  if (!/^[0-7]{1,12}$/.test(digits)) throw cutOff();
  return Number.parseInt(digits, 8);
}

/** Counts its own field as spaces. */
const checksum = (header) => header.reduce((sum, byte, at) => sum + (at >= 148 && at < 156 ? 32 : byte), 0);

function untilZero(bytes) {
  const end = bytes.indexOf(0);
  return text((end < 0 ? bytes : bytes.subarray(0, end)).subarray(0, MAX_NAME_BYTES));
}

function shortName(header) {
  const name = untilZero(header.subarray(0, 100));
  // Only the POSIX format has a prefix; GNU keeps other things there.
  const posix = text(header.subarray(257, 263)) === "ustar\0";
  const prefix = posix ? untilZero(header.subarray(345, 500)) : "";
  return prefix === "" ? name : `${prefix}/${name}`;
}

/** The path in a pax header, or null. Each record says how long it is: `12 path=abc\n`. */
function paxPath(data) {
  let path = null;
  for (let at = 0; at < data.byteLength; ) {
    const space = data.indexOf(32, at);
    const length = space < 0 ? NaN : Number(text(data.subarray(at, space)));
    if (!Number.isInteger(length) || length <= space - at + 1 || at + length > data.byteLength) throw cutOff();
    const record = data.subarray(space + 1, at + length - 1);
    const key = text(record.subarray(0, Math.max(0, record.indexOf(61))));
    if (key === "path") path = text(record.subarray(5));
    // These say that the file's data is not what follows.
    if (key === "size" || key.startsWith("GNU.sparse")) throw new BadArchive("the archive has a file stored in a way we cannot read");
    at += length;
  }
  return path;
}

/** Goes by the list at the end of the file, as every zip tool does. */
function zipFiles(bytes, limit) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = zipEnd(view);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff) throw tooMany();
  const files = [];
  let total = 0;
  for (let entry = 0; entry < count; entry += 1) {
    if (at + 46 > end || view.getUint32(at, true) !== 0x02014b50) throw cutOff();
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const sum = view.getUint32(at + 16, true);
    const packed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const madeOnUnix = view.getUint8(at + 5) === 3;
    const mode = madeOnUnix ? view.getUint32(at + 38, true) >>> 16 : 0;
    const local = view.getUint32(at + 42, true);
    const path = text(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (path.endsWith("/")) continue;
    if (![0, 0o100000].includes(mode & 0o170000)) throw notPlain(path);
    if (flags & 1) throw new BadArchive("the archive is protected with a password");
    total += size;
    if (total > limit) throw tooLarge(limit);
    if (files.length >= MAX_FILES) throw tooMany();
    if (local + 30 > bytes.byteLength || view.getUint32(local, true) !== 0x04034b50) throw cutOff();
    const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (from + packed > bytes.byteLength) throw cutOff();
    const data = zipData(bytes.subarray(from, from + packed), method, size, path);
    if (crc32(data) !== sum) throw cutOff();
    files.push({ path, data, executable: (mode & 0o111) !== 0 });
  }
  return files;
}

function zipEnd(view) {
  // A comment of up to 64 KiB may follow.
  for (let at = view.byteLength - 22; at >= Math.max(0, view.byteLength - 22 - 0xffff); at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50 && at + 22 + view.getUint16(at + 20, true) === view.byteLength) return at;
  }
  throw cutOff();
}

function zipData(packed, method, size, path) {
  if (method !== 0 && method !== 8) throw new BadArchive(`${path} is packed in a way we cannot read`);
  let data = packed;
  if (method === 8) {
    try {
      // At least 1, because 0 would mean no limit.
      data = inflateRawSync(packed, { maxOutputLength: Math.max(1, size) });
    } catch {
      throw cutOff();
    }
  }
  if (data.byteLength !== size) throw cutOff();
  return data;
}
