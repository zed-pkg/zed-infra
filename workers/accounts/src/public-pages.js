/**
 * What anybody may see without signing in: all packages, all orgs, one org and
 * one package. An org that has published nothing looks like one that does not
 * exist. Members, changes, who published a version and what proved the name are
 * only for members.
 */

import { findOrgs, nearInMeaning, packagesAt } from "../../shared/catalogue-search.js";
import { orgKeys } from "../../shared/org-keys.js";
import { isPackageCoordinate, orgName, packageName } from "../../shared/package-segment.js";
import { overReadLimit } from "../../shared/read-limit.js";
import { filesHref } from "./package-files.js";
import { PACKAGES_PER_PAGE, publicOrg, publicOrgs, publicPackage, searchPackages } from "../../shared/registry-db.js";
import { scanOf } from "../../shared/version-scans.js";
import { keysSection } from "./key-pages.js";
import { scanSection } from "./scan-section.js";
import { day, escape, packageHref, packageList, page, problem, repositoryLink, size, table } from "./pages.js";

const MAX_QUERY_LENGTH = 200;
const MAX_SIMILAR = 20;

const queryOf = (url) => (url.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH);

const searchForm = (path, label, hint, query) =>
  `<form method="get" action="${path}"><input type="search" name="q" size="32" aria-label="${label}" placeholder="${hint}" maxlength="${MAX_QUERY_LENGTH}" value="${escape(query)}"> <button>Search</button></form>`;

/** Runs `show` unless this address has asked too often. */
export const limited = (show) => async (context) =>
  (await overReadLimit(context.request, context.env))
    ? problem("Too many requests", "Try again in a minute.", "/packages", context.user, 429)
    : show(context);

const notFound = (user) =>
  problem("Not found", "It does not exist, or nothing has been published there yet.", "/packages", user, 404);

export const browse = limited(async ({ env, url, user, offset }) => {
  const query = queryOf(url);
  const [{ items, total }, near] = await Promise.all([
    searchPackages(env.DB, query, PACKAGES_PER_PAGE, offset),
    offset === 0 ? nearInMeaning(env, query) : null,
  ]);
  const segmentOf = ({ project, name }) => (project ? `${project}.${name}` : name);
  const shown = new Set(items.map((item) => `${item.org}/${segmentOf(item)}`));
  const similar = (await packagesAt(env.DB, near ?? [])).filter((item) => !shown.has(`${item.org}/${segmentOf(item)}`)).slice(0, MAX_SIMILAR);
  const rowOf = ({ org, project, name, description, latest }) => {
    const segment = segmentOf({ project, name });
    return `<tr><td><a href="${packageHref(org, segment)}"><code>${escape(packageName(org, segment))}</code></a>${note(description)}</td>
      <td><a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a></td><td><code>${escape(latest)}</code></td></tr>`;
  };
  const list = (found) => table(["Package", "Organization", "Latest"], found.map(rowOf));
  const href = (after) => `/packages?${escape(new URLSearchParams({ ...(query && { q: query }), after }))}`;
  const pages = [
    offset > 0 && `<a href="${href(Math.max(0, offset - PACKAGES_PER_PAGE))}">Newer</a>`,
    offset + PACKAGES_PER_PAGE < total && `<a href="${href(offset + PACKAGES_PER_PAGE)}">Older</a>`,
  ].filter(Boolean);
  return page(
    "Packages",
    `${searchForm("/packages", "Search packages", "a name, or what it should do", query)}
     ${items.length ? `${list(items)}<p>${pages.join(" · ")}</p>` : ""}
     ${similar.length ? `<h2>Similar to your search</h2>${list(similar)}` : ""}
     ${items.length + similar.length ? "" : `<p>${query ? "Nothing matches." : "Nothing has been published yet."}</p>`}`,
    { user, open: true },
  );
});

export const browseOrgs = limited(async ({ env, url, user, offset }) => {
  const query = queryOf(url);
  const { items, more } = query
    ? { items: await findOrgs(env.DB, query, await nearInMeaning(env, query)), more: false }
    : await publicOrgs(env.DB, offset);
  const rows = items.map(
    ({ slug, verified, packages, updated_at: updated, near = [] }) =>
      `<tr><td><a href="/orgs/${escape(slug)}"><code>${escape(orgName(slug))}</code></a>${verified ? note("Verified name") : ""}${note(near.map((name) => packageName(slug, name)).join(", "))}</td>
      <td>${packages}</td><td>${day(updated)}</td></tr>`,
  );
  const pages = [
    !query && offset > 0 && `<a href="/organizations?after=${Math.max(0, offset - PACKAGES_PER_PAGE)}">Previous</a>`,
    more && `<a href="/organizations?after=${offset + PACKAGES_PER_PAGE}">Next</a>`,
  ].filter(Boolean);
  return page(
    "Organizations",
    `${searchForm("/organizations", "Search organizations", "a name, or what its packages do", query)}
     ${rows.length ? table(["Organization", "Packages", "Updated"], rows) : `<p>${query ? "Nothing matches." : "No organization has published a package yet."}</p>`}
     <p>${pages.join(" · ")}</p>`,
    { user, open: true },
  );
});

export const showOrg = limited(async ({ env, user, params, offset }) => {
  const org = await publicOrg(env.DB, params.org, offset);
  if (!org) return notFound(user);
  return page(
    orgName(org.slug),
    `${org.verified ? "<p>This name is verified.</p>" : ""}
     <h2>Packages</h2>${packageList(org.packages, `/orgs/${escape(org.slug)}`, offset, PACKAGES_PER_PAGE)}
     ${keysSection(await orgKeys(env.DB, org.slug))}`,
    { user, open: true },
  );
});

export const showPackage = limited(async ({ env, user, params: { org, name } }) => {
  const found = isPackageCoordinate(org, name) ? await publicPackage(env.DB, org, name) : null;
  if (!found) return notFound(user);
  const rows = found.versions.map(
    (row) => `<tr><td><code>${escape(row.version)}</code> <a href="${filesHref(org, name, row.version)}">Files</a></td><td>${day(row.received_at)}</td><td>${size(row.size)}</td></tr>`,
  );
  const { version } = found.versions[0];
  return page(
    packageName(org, name),
    `${found.description ? `<p>${escape(found.description)}</p>` : ""}${repositoryLink(found.repo_url)}
     <p>Organization <a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a></p>
     ${table(["Version", "Published", "Size"], rows)}
     ${scanSection(version, await scanOf(env.DB, { org, name, version }))}`,
    { user, open: true },
  );
});

const note = (text) => (text ? `<br><span class="note">${escape(text)}</span>` : "");
