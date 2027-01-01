/** The files of a published version, to index a README and to let people's tools read code before they use it. */

import { BadArchive, readArchive, withoutTopFolder } from "../../shared/archive-files.js";

/** The answer goes into a model's context, and the archive into our memory. */
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;
const MAX_LISTED = 500;
const MAX_TEXT_CHARS = 40_000;
/** Letters that people cannot see, or that turn text around. */
const INVISIBLE = /[\p{Cf}\p{Co}\p{Cn}]|(?![\n\t\r])\p{Cc}/gu;

/** The files without the folder `pkg/`, or null when the archive cannot be read. Throws when the CDN is down. */
export async function archiveFiles(env, sha256) {
  for (const extension of ["tar.gz", "zip"]) {
    const response = await env.CDN.fetch(`https://cdn.zpkg.net/artifacts/${sha256}.${extension}`);
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`the CDN answered ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    try {
      return withoutTopFolder(readArchive(bytes));
    } catch (error) {
      if (error instanceof BadArchive) return null;
      throw error;
    }
  }
  throw new Error("the CDN does not have the file");
}

/** `{ files, total }`, or one file with a `path`: `{ path, size, text, truncated }`. `{ problem }` when that cannot be shown. */
export async function lookInside(env, { sha256, size }, path) {
  if (size > MAX_ARCHIVE_BYTES) return { problem: "This version is too large to look at here. Install it to see its files." };
  const files = await archiveFiles(env, sha256);
  if (!files) return { problem: "The files of this version cannot be read here." };
  if (path === undefined) {
    const listed = files.map(({ path: at, data }) => ({ path: shown(at), size: data.byteLength })).sort((a, b) => (a.path < b.path ? -1 : 1));
    return { files: listed.slice(0, MAX_LISTED), total: listed.length };
  }
  const file = files.find((one) => one.path === path);
  if (!file) return { problem: "There is no such file in this version. Leave out the path to see all files." };
  const text = textOf(file.data);
  if (text === null) return { problem: "This file is not text." };
  return { path, size: file.data.byteLength, text: shown(text.slice(0, MAX_TEXT_CHARS)), truncated: text.length > MAX_TEXT_CHARS };
}

/** Written out, so that nobody reads over them: `<U+202E>`. */
const shown = (text) => text.replace(INVISIBLE, (char) => `<U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}>`);

function textOf(data) {
  if (data.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
}
