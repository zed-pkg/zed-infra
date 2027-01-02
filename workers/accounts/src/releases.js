/** The feed of new releases, and the page of each with its questions and comments. The rules are in shared/release-comments.js. */

import { isOperator } from "../../shared/org-codes.js";
import { isPackageCoordinate, orgName, packageName } from "../../shared/package-segment.js";
import { overBrowseLimit } from "../../shared/read-limit.js";
import { memberRole } from "../../shared/registry-db.js";
import {
  addComment, canModerate, COMMENT_REFUSALS, commentsOf, latestReleases, MAX_COMMENT_LENGTH, MAX_DEPTH, releaseOf, removeComment,
} from "../../shared/release-comments.js";
import { avatar } from "./avatar.js";
import { SEARCH_SCRIPT } from "./live-search.js";
import { filesHref } from "./package-files.js";
import { day, escape, hidden, packageHref, page, problem, redirect, releaseHref, repositoryLink, size, table } from "./pages.js";
import { limited, results } from "./public-pages.js";

const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/;
/** The release that a form or an address names, or null. */
const named = (org, name, version) => (isPackageCoordinate(org, name) && VERSION.test(version ?? "") ? { org, name, version } : null);

const notFound = (user) => problem("Not found", "There is no such release, or it was withdrawn.", "/releases", user, 404);
const minute = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ");

export const feed = limited(async ({ env, url, user }) => {
  const before = Number(url.searchParams.get("before"));
  const { items, next } = await latestReleases(env.DB, Number.isSafeInteger(before) && before > 0 ? before : null);
  const rows = items.map(
    ({ org, name, version, description, received_at: at, comments }) => `<tr><td><a href="${releaseHref(org, name, version)}"><code>${escape(packageName(org, name))}</code> ${escape(version)}</a>
      ${description ? `<br><span class="note">${escape(description)}</span>` : ""}</td><td>${minute(at)}</td><td>${comments ?? ""}</td></tr>`,
  );
  return page(
    "New releases",
    `<p>What was published last. Open a release to ask about it. Times are in UTC.</p><p id="search-status" class="note" role="status" style="margin:0"></p>
     ${results(rows.length || next ? table(["Release", "Published", "Comments"], rows) : "<p>Nothing has been published yet.</p>", next && `/releases?before=${next}`)}`,
    { user, open: true, script: SEARCH_SCRIPT },
  );
}, overBrowseLimit);

const commentForm = (release, { to, member, label }) =>
  `<form method="post" action="/comments">${hidden({ ...release, ...(to && { to }) })}
     <label>${label}<br><textarea name="body" required maxlength="${MAX_COMMENT_LENGTH}" rows="4" cols="60" style="font:inherit;max-width:100%;box-sizing:border-box"></textarea></label>
     ${member ? `<label><input type="checkbox" name="as_member" value="yes" checked> Show that I belong to ${escape(orgName(release.org))}</label>` : ""}
     <button>${to ? "Reply" : "Send"}</button></form>`;

/** One comment with its replies. */
function commentHtml(comment, release, viewer) {
  const { id, depth, gone } = comment;
  const replies = comment.replies.map((one) => commentHtml(one, release, viewer)).join("");
  const indent = depth > 0 ? "margin-left:1.25rem;padding-left:.75rem;border-left:2px solid #8884" : "";
  const inside = gone
    ? '<p class="note">This comment was removed.</p>'
    : `<p style="margin:0"><span class="who">${avatar({ id: comment.user_id, avatar: comment.avatar }, 20)}<strong>${escape(comment.username)}</strong></span>
         ${comment.member ? `<strong class="note">${escape(orgName(release.org))}</strong>` : ""} <a class="note" href="#c-${id}">${minute(comment.created_at)}</a></p>
       <div dir="auto" style="white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:isolate">${escape(comment.body)}</div>
       ${viewer.canWrite && depth < MAX_DEPTH ? `<details><summary>Reply</summary>${commentForm(release, { to: id, member: viewer.role !== null, label: `Your reply to ${escape(comment.username)}` })}</details>` : ""}
       ${viewer.userId === comment.user_id || viewer.operator || canModerate(viewer.role) ? `<form method="post" action="/comments/remove">${hidden({ id })}<button>Remove</button></form>` : ""}`;
  return `<article id="c-${id}" style="margin-top:1rem;${indent}">${inside}${replies}</article>`;
}

function invitation(user, release, role) {
  if (!user) return '<p><a href="/login">Sign in</a> to ask a question or to answer one.</p>';
  if (!user.username) return '<p><a href="/account/username">Pick a username</a> to write here. It is shown next to what you write.</p>';
  return `${commentForm(release, { member: role !== null, label: "Ask a question or write a comment" })}
    <p class="note">Everybody can read it, with your username <strong>${escape(user.username)}</strong>. You can remove it at any time. It is plain text.</p>`;
}

export const show = limited(async ({ env, user, params }) => {
  const release = named(params.org, params.name, params.version);
  const found = release && (await releaseOf(env.DB, release.org, release.name, release.version));
  if (!found) return notFound(user);
  const { org, name, version } = release;
  const [comments, role, operator] = await Promise.all([
    found.show_comments ? commentsOf(env.DB, org, name, version) : [],
    user ? memberRole(env.DB, user.id, org) : null,
    user ? isOperator(env.DB, user.id, env.OPERATORS) : false,
  ]);
  const viewer = { canWrite: Boolean(user?.username), userId: user?.id, role, operator };
  const owner = `<code>${escape(orgName(org))}</code>`;
  return page(
    `${packageName(org, name)} ${version}`,
    `${found.description ? `<p>${escape(found.description)}</p>` : ""}${repositoryLink(found.repo_url)}
     <p>Published ${day(found.received_at)} · ${size(found.size)} · <a href="${filesHref(org, name, version)}">Files</a> · <a href="${packageHref(org, name)}">All versions</a>
       · by ${found.org_page || role ? `<a href="/orgs/${escape(org)}">${owner}</a>` : owner}</p>
     <h2 id="comments">Questions and comments</h2>
     ${found.show_comments
       ? `${comments.map((one) => commentHtml(one, release, viewer)).join("") || "<p>None yet.</p>"}<hr>${invitation(user, release, role)}`
       : "<p>This organization has switched them off.</p>"}`,
    { user, open: true },
  );
});

export async function write({ env, form, user }) {
  const release = named(form?.get("org"), form?.get("name"), form?.get("version"));
  if (!release) return form ? notFound(user) : problem("Nothing was sent", COMMENT_REFUSALS.invalid_comment[1], "/releases", user, 422);
  const back = releasePath(release);
  const { id, error } = await addComment(env.DB, user.id, release, { body: form.get("body"), to: form.get("to"), asMember: form.get("as_member") === "yes" });
  if (!error) return redirect(`${back}#c-${id}`);
  const [status, reason] = COMMENT_REFUSALS[error];
  return problem("Nothing was sent", reason, error === "no_username" ? "/account/username" : back, user, status);
}

export async function remove({ env, form, user }) {
  const operator = await isOperator(env.DB, user.id, env.OPERATORS);
  const release = await removeComment(env.DB, user.id, String(form?.get("id") ?? ""), { operator });
  return release ? redirect(`${releasePath(release)}#comments`) : problem("Nothing was removed", "It is gone already, or somebody else wrote it.", "/releases", user, 404);
}

const releasePath = ({ org, name, version }) => `/releases/${org}/${name}/${encodeURIComponent(version)}`;
