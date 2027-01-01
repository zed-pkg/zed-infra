/**
 * What anybody may see without signing in: all packages, all orgs, one org and
 * one package. An org that has published nothing looks like one that does not
 * exist. Members, changes, who published a version and what proved the name are
 * only for members.
 */

import { isPackageCoordinate, orgName, packageName } from "../../shared/package-segment.js";
import { overReadLimit } from "../../shared/read-limit.js";
import { filesHref } from "./package-files.js";
import { PACKAGES_PER_PAGE, publicOrg, publicOrgs, publicPackage, searchPackages } from "../../shared/registry-db.js";
import { movedNote } from "./move-pages.js";
import { day, escape, packageHref, packageList, page, problem, repositoryLink, size, table } from "./pages.js";

const MAX_QUERY_LENGTH = 200;

/** Runs `show` unless this address has asked too often. */
export const limited = (show) => async (context) =>
  (await overReadLimit(context.request, context.env))
    ? problem("Too many requests", "Try again in a minute.", "/packages", context.user, 429)
    : show(context);

const notFound = (user) =>
  problem("Not found", "It does not exist, or nothing has been published there yet.", "/packages", user, 404);

export const browse = limited(async ({ env, url, user, offset }) => {
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH);
  const { items, total } = await searchPackages(env.DB, query, PACKAGES_PER_PAGE, offset);
  const rows = items.map(({ org, project, name, description, latest }) => {
    const segment = project ? `${project}.${name}` : name;
    return `<tr><td><a href="${packageHref(org, segment)}"><code>${escape(packageName(org, segment))}</code></a>${note(description)}</td>
      <td><a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a></td><td><code>${escape(latest)}</code></td></tr>`;
  });
  const href = (after) => `/packages?${escape(new URLSearchParams({ ...(query && { q: query }), after }))}`;
  const pages = [
    offset > 0 && `<a href="${href(Math.max(0, offset - PACKAGES_PER_PAGE))}">Newer</a>`,
    offset + PACKAGES_PER_PAGE < total && `<a href="${href(offset + PACKAGES_PER_PAGE)}">Older</a>`,
  ].filter(Boolean);
  return page(
    "Packages",
    `<form method="get" action="/packages"><input type="search" name="q" aria-label="Search packages" maxlength="${MAX_QUERY_LENGTH}" value="${escape(query)}"> <button>Search</button></form>
     ${rows.length ? `${table(["Package", "Organization", "Latest"], rows)}<p>${pages.join(" · ")}</p>` : `<p>${query ? "Nothing matches." : "Nothing has been published yet."}</p>`}`,
    { user, open: true },
  );
});

export const browseOrgs = limited(async ({ env, user, offset }) => {
  const { items, more } = await publicOrgs(env.DB, offset);
  const rows = items.map(
    ({ slug, verified, packages, updated_at: updated }) =>
      `<tr><td><a href="/orgs/${escape(slug)}"><code>${escape(orgName(slug))}</code></a>${verified ? note("Verified name") : ""}</td>
      <td>${packages}</td><td>${day(updated)}</td></tr>`,
  );
  const pages = [
    offset > 0 && `<a href="/organizations?after=${Math.max(0, offset - PACKAGES_PER_PAGE)}">Previous</a>`,
    more && `<a href="/organizations?after=${offset + PACKAGES_PER_PAGE}">Next</a>`,
  ].filter(Boolean);
  return page(
    "Organizations",
    `${rows.length ? table(["Organization", "Packages", "Updated"], rows) : "<p>No organization has published a package yet.</p>"}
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
     <h2>Packages</h2>${packageList(org.packages, `/orgs/${escape(org.slug)}`, offset, PACKAGES_PER_PAGE)}`,
    { user, open: true },
  );
});

export const showPackage = limited(async ({ env, user, params: { org, name } }) => {
  const found = isPackageCoordinate(org, name) ? await publicPackage(env.DB, org, name) : null;
  if (!found) return notFound(user);
  const rows = found.versions.map(
    (row) => `<tr><td><code>${escape(row.version)}</code> <a href="${filesHref(org, name, row.version)}">Files</a></td><td>${day(row.received_at)}</td><td>${size(row.size)}</td></tr>`,
  );
  return page(
    packageName(org, name),
    `${movedNote(found)}${found.description ? `<p>${escape(found.description)}</p>` : ""}${repositoryLink(found.repo_url)}
     <p>Organization <a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a></p>
     ${table(["Version", "Published", "Size"], rows)}`,
    { user, open: true },
  );
});

const note = (text) => (text ? `<br><span class="note">${escape(text)}</span>` : "");
