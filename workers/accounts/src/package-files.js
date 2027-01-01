/**
 * What is inside a published version, for anybody. The registry Worker reads
 * the archive, because this one has no storage. Everything in it was written
 * by strangers, so it is shown as plain text and never as a page or a picture.
 */
import { escape, packageHref, page, problem, size, table } from "./pages.js";

const MAX_VERSION_LENGTH = 128;
const MAX_PATH_LENGTH = 4096;
const NO_PREVIEW = {
  too_large: "Only packages of up to 1 MB can be looked at here. Install it to see its files.",
  unreadable: "The files of this package cannot be shown here. Install it to see them.",
};

export async function showFiles({ env, url, user, params: { org, name } }) {
  const version = url.searchParams.get("version") ?? "";
  const path = url.searchParams.get("path") ?? undefined;
  const back = packageHref(org, name);
  const missing = () => problem("Not found", "There is no such version or file, or it was withdrawn.", back, user, 404);
  if (version === "" || version.length > MAX_VERSION_LENGTH || path?.length > MAX_PATH_LENGTH) return missing();

  const response = await env.REGISTRY.fetch("https://registry.zpkg.net/files", {
    method: "POST",
    body: JSON.stringify({ org, name, version, path }),
  });
  const body = await response.json();
  if (response.status === 404) return missing();
  if (response.status === 422) return problem("No preview", NO_PREVIEW[body.error] ?? NO_PREVIEW.unreadable, back, user, 422);
  if (response.status !== 200) throw new Error(`the registry answered ${response.status}`);

  const crumbs = `<p><a href="${back}"><code>${escape(name)}</code></a> ${escape(version)}</p>`;
  return path === undefined ? listPage(body, crumbs, org, name, version, user) : filePage(body, crumbs, filesHref(org, name, version), user);
}

/** Already escaped, for an attribute. */
export function filesHref(org, name, version, path) {
  return `${packageHref(org, name)}/files?${escape(new URLSearchParams({ version, ...(path !== undefined && { path }) }))}`;
}

function listPage({ files, total }, crumbs, org, name, version, user) {
  const rows = files.map(
    ({ path, size: bytes }) => `<tr><td><a href="${filesHref(org, name, version, path)}"><code>${visible(path)}</code></a></td><td>${size(bytes)}</td></tr>`,
  );
  const rest = total > files.length ? `<p>These are the first ${files.length} of ${total} files.</p>` : "";
  return page("Files", `${crumbs}${table(["File", "Size"], rows)}${rest}`, { user, open: true });
}

function filePage({ path, size: bytes, text }, crumbs, all, user) {
  const content = text === null ? "<p>This file is not text, or it is too long to show here.</p>" : `<pre><code>${visible(text)}</code></pre>`;
  return page("File", `${crumbs}<p><a href="${all}">All files</a></p><h2><code>${visible(path)}</code></h2><p class="note">${size(bytes)}</p>${content}`, {
    user,
    open: true,
  });
}

/** Characters that change the order or hide text would let code look like other code. */
const visible = (text) =>
  escape(text).replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, (char) => `<mark>U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}</mark>`);
