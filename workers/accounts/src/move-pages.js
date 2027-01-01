/** The pages for moving a package to another name. */

import { orgName, packageName } from "../../shared/package-segment.js";
import { day, escape, hidden, packageHref, page } from "./pages.js";

const code = (org, name) => `<code>${escape(packageName(org, name))}</code>`;
const link = (org, name) => `<a href="${packageHref(org, name)}">${code(org, name)}</a>`;
const button = (action, fields, label) => `<form method="post" action="${action}">${hidden(fields)}<button>${label}</button></form>`;

const ENDINGS = {
  cancelled: "an owner cancelled it",
  declined: "the other organization declined",
  stopped: "it was stopped during the waiting time",
  expired: "nobody approved it in 5 days",
  void: "it was no longer possible",
};

/** What is happening, for a notice or the top of the page. HTML. */
function summary(row) {
  const [from, to] = [code(row.org, row.name), code(row.to_org, row.to_name)];
  if (row.outcome === "done") return `${from} moved to ${to} on ${day(row.ended_at)}`;
  if (row.outcome) return `${from} did not move to ${to} (${ENDINGS[row.outcome]})`;
  if (row.approved_at !== null) return `${from} moves to ${to} on ${day(row.finish_at)}`;
  return row.receiving
    ? `${escape(row.from_login)} wants to move ${from} to ${to}, in your organization. Answer by ${day(row.expires_at)}`
    : `The move of ${from} to ${to} waits for an owner of ${escape(orgName(row.to_org))}, until ${day(row.expires_at)}`;
}

/** Shown on every page while a move is open. */
export const openMoves = (rows) =>
  rows.map((row) => `<p class="notice">${summary(row)}. <a href="/moves/${escape(row.id)}">Look at it</a></p>`).join("");

/** On the page of a package that has moved. */
export function movedNote({ moved_to_org: org, moved_to_name: name, move_ready: ready }) {
  if (!org) return "";
  return `<p class="notice">This package has moved to ${ready ? `${link(org, name)}. New versions come out there.` : `${code(org, name)}. The first version there is not out yet.`}
    What is here can still be installed.</p>`;
}

/** What an owner can do about a package's name. */
export function moveLinks({ org, name, role, moved_to_org: moved, move_id: open }) {
  if (role !== "owner") return "";
  if (moved) {
    return `<p class="note">You can let this name take new versions again. It then stops pointing to the new one.</p>
      ${button("/moves/reopen", { org, name }, "Open this name again")}`;
  }
  return open
    ? `<p><a href="/moves/${escape(open)}">This package is about to move</a></p>`
    : `<p><a href="/moves/new?${escape(new URLSearchParams({ org, name }))}">Move this package to another name or organization</a></p>`;
}

export function newMovePage(user, { org, name }, recent) {
  return page(
    `Move ${packageName(org, name)}`,
    `<p>New versions will come out under the new name.</p>
     <ul><li>All versions so far stay under ${code(org, name)}. Projects that use them keep working.</li>
       <li>The old name takes no new versions, and its page points to the new name.</li>
       <li>People change the name in their own projects when they want the new versions. Nothing changes for them by itself.</li>
       <li>If you own the new organization too, it moves at once. Otherwise an owner there has 5 days to approve, and then
         either of you can still stop it for 7 days.</li></ul>
     <p>The next version needs the new name in its manifest, and a repository that names the new organization.</p>
     ${recent
      ? `<form method="post" action="/moves">${hidden({ org, name })}
           <label>New name <input name="to" required maxlength="214" placeholder="@acme.net.http" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
           <button>Move it</button></form>`
      : signInFirst}
     <p><a href="${packageHref(org, name)}">Go back</a></p>`,
    { user },
  );
}

const signInFirst = `<p>This needs a sign-in from the last 10 minutes. Sign in again, then come back to this package.</p>
  <p><a class="button" href="/login">Sign in again</a></p>`;

export function movePage(user, move, recent) {
  const { id, org, name, to_org: toOrg, to_name: toName } = move;
  const open = move.outcome === null;
  const waiting = open && move.approved_at === null;
  const answer = waiting && move.receiving;
  return page(
    `Move of ${packageName(org, name)}`,
    `<p>${summary(move)}.</p>
     ${open && !move.possible
      ? "<p>It is no longer possible: the person who started it has left the organization, or the new name was taken. Stop it to start another one.</p>" : ""}
     ${answer && move.possible ? approval(move, recent) : ""}
     ${waiting && !move.receiving ? "<p>Send the address of this page to an owner of that organization. They see a notice on every page too.</p>" : ""}
     ${open ? button("/moves/end", { id }, answer && !move.giving ? "Decline" : "Stop this move") : ""}
     ${move.outcome === "done" ? `<p>Publish the next version as ${code(toOrg, toName)}.</p>` : ""}
     <p><a href="${packageHref(org, name)}">Look at ${code(org, name)}</a></p>`,
    { user },
  );
}

function approval({ id, org, name, to_org: toOrg, to_name: toName }, recent) {
  return `<h2>If you approve</h2>
    <ul><li>After 7 days, unless one of you stops it, ${code(org, name)} points to ${code(toOrg, toName)}.</li>
      <li>The new name is in your organization, so its members publish the new versions. The older ones stay where they are.</li>
      <li>Look at ${link(org, name)} first. People who use it will expect the same package from you.</li></ul>
    ${recent ? button("/moves/approve", { id }, "Approve") : signInFirst}`;
}
