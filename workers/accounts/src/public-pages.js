/**
 * What anybody may see without signing in: all packages, all orgs, one org and
 * one package. An org that has published nothing looks like one that does not
 * exist. Members, changes, who published a version and what proved the name are
 * only for members.
 */

import { findOrgs, nearInMeaning, packagesAt } from "../../shared/catalogue-search.js";
import { contactIn } from "../../shared/org-privacy.js";
import { orgKeys } from "../../shared/org-keys.js";
import { isPackageCoordinate, orgName, packageName } from "../../shared/package-segment.js";
import { overBrowseLimit, overReadLimit } from "../../shared/read-limit.js";
import { contactLinks } from "./contact-pages.js";
import { logosOf, withLogo } from "./logos.js";
import { filesHref } from "./package-files.js";
import { MIN_MEANING_LENGTH, SEARCH_SCRIPT } from "./live-search.js";
import { PACKAGES_PER_PAGE, publicOrg, publicOrgs, publicPackage, searchPackages } from "../../shared/registry-db.js";
import { scanOf } from "../../shared/version-scans.js";
import { keysSection } from "./key-pages.js";
import { scanSection } from "./scan-section.js";
import { movedNote } from "./move-pages.js";
import { day, escape, packageHref, packageList, page, problem, releaseHref, repositoryLink, size, table } from "./pages.js";

const MAX_QUERY_LENGTH = 200;
const MAX_SIMILAR = 20;
/** A search shows its best results, a page at a time, and no more than these in all. */
const MAX_FOUND = 100;

const queryOf = (url) => (url.searchParams.get("q") ?? "").trim().slice(0, MAX_QUERY_LENGTH);

const searchForm = (path, label, hint, query) =>
  `<form id="search" method="get" action="${path}"><input type="search" name="q" size="32" aria-label="${label}" placeholder="${hint}" maxlength="${MAX_QUERY_LENGTH}" value="${escape(query)}"> <button>Search</button></form>
   <p id="search-status" class="note" role="status" style="min-height:1.5em;margin:0"></p>`;

/** What `live-search.js` replaces, and where it adds rows. `end` comes after the last row of all. */
export const results = (content, next, end = "") =>
  `<div id="results">${content}${next ? `<p id="more"><a href="${escape(next)}">More</a></p>` : ""}${end ? `<div id="end">${end}</div>` : ""}</div>`;

/** Where the next page is. A search keeps its words. */
const nextPage = (path, query, after) => `${path}?${new URLSearchParams({ ...(query && { q: query }), after })}`;
/** Where this page starts. A search ends after its best results. */
const startOf = (query, offset) => (query && offset >= MAX_FOUND ? 0 : offset);

/**
 * What is near in meaning, null if that search did not answer, and undefined if it was not asked. `by=text` is the
 * quick answer for `live-search.js`, which also asks for the whole one.
 */
const meaningOf = (env, url, query) => (query.length < MIN_MEANING_LENGTH || url.searchParams.get("by") === "text" ? undefined : nearInMeaning(env, query));

/** Says that an answer is not the whole one. `live-search.js` looks for `#partial` and does not keep such an answer. */
const partial = (path, query) =>
  `<p id="partial">The search by meaning did not answer, so this is only what has your exact words in it. <a href="${path}?${escape(new URLSearchParams({ q: query }))}">Search again</a></p>`;

/** Runs `show` unless this address has asked too often. */
export const limited = (show, over = overReadLimit) => async (context) =>
  (await over(context.request, context.env))
    ? problem("Too many requests", "Try again in a minute.", "/packages", context.user, 429)
    : show(context);

const notFound = (user) =>
  problem("Not found", "It does not exist, or nothing has been published there yet.", "/packages", user, 404);

export const browse = limited(async ({ env, url, user, offset }) => {
  const query = queryOf(url);
  const start = startOf(query, offset);
  const after = start + PACKAGES_PER_PAGE;
  const meaning = meaningOf(env, url, query);
  // A search reads the pages before this one too, so that nothing similar repeats them.
  const { items: found, total } = query ? await searchPackages(env.DB, query, Math.min(after, MAX_FOUND)) : await searchPackages(env.DB, "", PACKAGES_PER_PAGE, start);
  const items = query ? found.slice(start) : found;
  const more = after < (query ? Math.min(total, MAX_FOUND) : total);
  const segmentOf = ({ project, name }) => (project ? `${project}.${name}` : name);
  const shown = new Set(found.map((item) => `${item.org}/${segmentOf(item)}`));
  // What is similar comes after all that matches, so an earlier page does not wait for it.
  const near = more ? undefined : await meaning;
  const similar = (await packagesAt(env.DB, near ?? [])).filter((item) => !shown.has(`${item.org}/${segmentOf(item)}`)).slice(0, Math.min(MAX_SIMILAR, MAX_FOUND - found.length));
  const logos = await logosOf(env.DB, [...items, ...similar].map((item) => ({ org: item.org, name: segmentOf(item) })));
  const rowOf = ({ org, project, name, description, latest }) => {
    const segment = segmentOf({ project, name });
    return `<tr><td>${withLogo(logos.package(org, segment), `<a href="${packageHref(org, segment)}"><code>${escape(packageName(org, segment))}</code></a>${note(description)}`)}</td>
      <td>${withLogo(logos.org(org), `<a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a>`)}</td><td><code>${escape(latest)}</code></td></tr>`;
  };
  const list = (rows) => table(["Package", "Organization", "Latest"], rows.map(rowOf));
  return page(
    "Packages",
    `${searchForm("/packages", "Search packages", "a name, or what it should do", query)}
     ${results(
       items.length ? list(items) : similar.length || near === null ? "" : `<p>${query ? "Nothing matches." : "Nothing has been published yet."}</p>`,
       more && nextPage("/packages", query, after),
       `${query && !more && total > MAX_FOUND ? `<p>These are the best ${MAX_FOUND}. Add a word to find others.</p>` : ""}${similar.length ? `<h2>Similar to your search</h2>${list(similar)}` : ""}${near === null ? partial("/packages", query) : ""}`,
     )}`,
    { user, open: true, script: SEARCH_SCRIPT },
  );
}, overBrowseLimit);

export const browseOrgs = limited(async ({ env, url, user, offset }) => {
  const query = queryOf(url);
  const start = startOf(query, offset);
  const after = start + PACKAGES_PER_PAGE;
  const near = query ? await meaningOf(env, url, query) : undefined;
  const found = query ? await findOrgs(env.DB, query, near, MAX_FOUND, Boolean(user)) : null;
  const { items, more } = found ? { items: found.slice(start, after), more: after < found.length } : await publicOrgs(env.DB, start, Boolean(user));
  const logos = await logosOf(env.DB, items.map(({ slug }) => ({ org: slug })));
  const rows = items.map(
    ({ slug, verified, packages, updated_at: updated, near = [], ...row }) =>
      `<tr><td>${withLogo(logos.org(slug), `<a href="/orgs/${escape(slug)}"><code>${escape(orgName(slug))}</code></a>${verified ? note("Verified name") : ""}${note(near.map((name) => packageName(slug, name)).join(", "))}`)}</td>
      <td>${packages ?? "not shown"}</td><td>${updated === null ? "" : day(updated)}</td><td>${contactLinks(contactIn(row), "<br>")}</td></tr>`,
  );
  return page(
    "Organizations",
    `${searchForm("/organizations", "Search organizations", "a name, or what its packages do", query)}
     ${results(
       rows.length ? table(["Organization", "Packages", "Updated", "Contact"], rows) : near === null ? "" : `<p>${query ? "Nothing matches." : "No organization has published a package yet."}</p>`,
       more && nextPage("/organizations", query, after),
       // What is near in meaning would come last.
       !more && near === null ? partial("/organizations", query) : "",
     )}`,
    { user, open: true, script: SEARCH_SCRIPT },
  );
}, overBrowseLimit);

export const showOrg = limited(async ({ env, user, params, offset }) => {
  const org = await publicOrg(env.DB, params.org, offset, Boolean(user));
  if (!org) return notFound(user);
  const contact = contactLinks(contactIn(org));
  const logos = await logosOf(env.DB, [{ org: org.slug }, ...(org.packages?.items ?? [])]);
  return page(
    orgName(org.slug),
    `${org.verified ? "<p>This name is verified.</p>" : ""}
     <p>Contact: ${contact || "not shown"}</p>
     <h2>Packages</h2>${org.packages ? packageList(org.packages, logos, `/orgs/${escape(org.slug)}`, offset, PACKAGES_PER_PAGE) : "<p>This organization does not list its packages.</p>"}
     ${keysSection(await orgKeys(env.DB, org.slug))}`,
    { user, open: true, logo: logos.org(org.slug, 40) },
  );
});

export const showPackage = limited(async ({ env, user, params: { org, name } }) => {
  const found = isPackageCoordinate(org, name) ? await publicPackage(env.DB, org, name) : null;
  if (!found) return notFound(user);
  const rows = found.versions.map(
    (row) => `<tr><td><code>${escape(row.version)}</code> <a href="${filesHref(org, name, row.version)}">Files</a> <a href="${releaseHref(org, name, row.version)}">Comments</a></td><td>${day(row.received_at)}</td><td>${size(row.size)}</td></tr>`,
  );
  const { version } = found.versions[0];
  const logos = await logosOf(env.DB, [{ org, name }]);
  return page(
    packageName(org, name),
    `${movedNote(found)}${found.description ? `<p>${escape(found.description)}</p>` : ""}${repositoryLink(found.repo_url)}
     <p>Organization ${found.org_page ? `${logos.org(org)} <a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a>` : `<code>${escape(orgName(org))}</code>`}</p>
     ${table(["Version", "Published", "Size"], rows)}
     ${scanSection(version, await scanOf(env.DB, { org, name, version }))}`,
    { user, open: true, logo: logos.package(org, name, 40) },
  );
});

const note = (text) => (text ? `<br><span class="note">${escape(text)}</span>` : "");
