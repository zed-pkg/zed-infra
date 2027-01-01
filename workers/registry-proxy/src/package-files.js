/**
 * The files of a published version, for the preview on app.zpkg.net.
 *
 * Only what anybody can install is shown: a version that was withdrawn or
 * taken down is "not found" here too. Archives come from strangers, so the
 * limits hold for the packed and for the unpacked size.
 */
import { BadArchive, readArchive, withoutTopFolder } from "../../shared/archive-files.js";
import { NonPublicObjectError, requirePublicObject } from "../../shared/public-visibility.js";
import { publicVersion } from "../../shared/registry-db.js";

const MAX_PACKED_BYTES = 1024 * 1024;
const MAX_UNPACKED_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_LISTED = 1000;

const notFound = { status: 404, body: { error: "not_found" } };
const noPreview = (error) => ({ status: 422, body: { error } });

/** `{ files, total }`, or with a `path` that one file: `{ path, size, text }`, where `text` is null if it cannot be shown. */
export async function packageFiles(env, { org, name, version, path }) {
  const found = await publicVersion(env.DB, org, name, version);
  if (!found) return notFound;
  if (found.size > MAX_PACKED_BYTES) return noPreview("too_large");
  const bytes = await storedArchive(env.ARTIFACTS, found.sha256);
  if (!bytes) return notFound;

  let files;
  try {
    files = withoutTopFolder(readArchive(bytes, MAX_UNPACKED_BYTES));
  } catch (error) {
    if (error instanceof BadArchive) return noPreview("unreadable");
    throw error;
  }
  if (path === undefined) {
    const listed = files.map(({ path: at, data }) => ({ path: at, size: data.byteLength }));
    listed.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { status: 200, body: { files: listed.slice(0, MAX_LISTED), total: listed.length } };
  }
  const file = files.find((one) => one.path === path);
  return file ? { status: 200, body: { path, size: file.data.byteLength, text: textOf(file.data) } } : notFound;
}

/** D1 does not say which of the two formats it is. */
async function storedArchive(bucket, sha256) {
  const object = (await bucket.get(`artifacts/${sha256}.tar.gz`)) ?? (await bucket.get(`artifacts/${sha256}.zip`));
  if (!object) return null;
  try {
    requirePublicObject(object);
  } catch (error) {
    await object.body.cancel();
    if (error instanceof NonPublicObjectError) return null;
    throw error;
  }
  return new Uint8Array(await object.arrayBuffer());
}

function textOf(data) {
  if (data.byteLength > MAX_TEXT_BYTES || data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}
