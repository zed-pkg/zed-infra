/** The pages for handing an org to somebody else. */

import { isDomainOrg, orgName, reversed } from "../../shared/package-segment.js";
import { avatar } from "./avatar.js";
import { day, escape, hidden, page, table } from "./pages.js";

const code = (org) => `<code>${escape(orgName(org))}</code>`;
const person = ({ to_provider: provider, to_login: login }) => `<strong>${provider === "zpkg" ? "" : `${escape(provider)}.com/`}${escape(login)}</strong>`;
const button = (action, fields, label) => `<form method="post" action="${action}">${hidden(fields)}<button>${label}</button></form>`;

/** What is happening, for a list or a notice. HTML. */
export function summary(row) {
  const org = code(row.org);
  if (row.outcome === "done") return `${org} went from ${escape(row.from_login)} to ${person(row)} on ${day(row.ended_at)}`;
  if (row.outcome) return `${org} was not handed over (${ENDINGS[row.outcome]})`;
  if (row.approved_at !== null) return `${org} goes to ${person(row)} on ${day(row.finish_at)}`;
  return row.receiving
    ? `${escape(row.from_login)} wants to hand ${org} to you. Answer by ${day(row.expires_at)}`
    : `${org} is offered to ${person(row)}, who can answer until ${day(row.expires_at)}`;
}

const ENDINGS = {
  cancelled: "an owner cancelled it",
  declined: "the other person declined",
  stopped: "it was stopped during the waiting time",
  expired: "nobody approved it in 5 days",
  void: "it was no longer possible",
};

/** Shown on every page while a transfer is open, and for 30 days after one. */
export const notices = (rows) =>
  rows.map((row) => `<p class="notice">${summary(row)}. <a href="/transfers/${escape(row.id)}">Look at it</a></p>`).join("");

export function transfersPage(user, rows) {
  return page(
    "Transfers",
    rows.length
      ? `<ul>${rows.map((row) => `<li><a href="/transfers/${escape(row.id)}">${day(row.started_at)}</a>: ${summary(row)}</li>`).join("")}</ul>`
      : "<p>None. To hand an organization to somebody else, open it under <a href=\"/orgs\">Organizations</a>.</p>",
    { user },
  );
}

const signInFirst = `<p>This needs a sign-in from the last 10 minutes.</p>
  <p><a class="button" href="/login?to=transfers">Sign in again</a></p>`;

export function namePage(user, { org }, recent) {
  return page(
    `Hand ${orgName(org)} to somebody else`,
    `<p>The other person gets every package in ${code(org)}, and you and all other members lose access.
       They have to show that the name is theirs, as for a claim: ${isDomainOrg(org)
         ? `the domain <code>${escape(reversed(org))}</code>`
         : `a domain such as <code>${escape(org)}.org</code> and an account of that name on GitHub, GitLab or Bitbucket, or two such accounts`}.</p>
     ${recent
      ? `<form method="post" action="/transfers/check">${hidden({ org })}
           <label>Their zpkg username <input name="username" required maxlength="31" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
           <button>Continue</button></form>`
      : signInFirst}`,
    { user },
  );
}

export function confirmPage(user, offer, person) {
  const name = escape(person.username);
  return page(
    `Hand ${orgName(offer.org)} to ${person.username}?`,
    `<div class="card person">${avatar(person, 56)}<div><p><strong>${name}</strong></p><p class="note">Since ${day(person.created_at)}</p></div></div>
     <p>Ask the other person for their username, and check that this is the right one.</p>
     ${contents(offer)}
     <h2>What happens</h2>
     <ol><li>${name} has 5 days to approve.</li>
       <li>${offer.published ? "After that, either of you can still stop it for 7 days." : "Nothing was ever published here, so it changes hands as soon as they approve."}</li>
       <li>Then all members lose access, and tokens made for this organization stop working.</li></ol>
     <p>A GitHub repository does not move with it. Transfer that on GitHub.</p>
     ${button("/transfers", { org: offer.org, username: person.username }, `Offer it to ${name}`)}
     <p><a href="/orgs/${escape(offer.org)}">Go back</a></p>`,
    { user },
  );
}

export function transferPage(user, transfer, recent) {
  const { id, org } = transfer;
  const open = transfer.outcome === null;
  const answer = open && transfer.offered && transfer.receiving && transfer.approved_at === null;
  return page(
    `Transfer of ${orgName(org)}`,
    `<p>${summary(transfer)}.</p>
     ${open && !transfer.offered
      ? `<p>${escape(transfer.from_login)}, who started this, can no longer hand the organization on, so it cannot happen. Stop it to start another transfer.</p>` : ""}
     ${answer ? approval(transfer, recent) : ""}
     ${open && transfer.offered && !transfer.receiving && transfer.approved_at === null
      ? "<p>Send the address of this page to the other person. They sign in to that account and approve here. They see a notice on every page too.</p>" : ""}
     ${open ? button("/transfers/end", { id }, answer ? "Decline" : "Stop this transfer") : ""}
     ${transfer.outcome === "done"
      ? `<p>If this was not meant to happen, <a href="https://github.com/zed-pkg/zed-infra/issues">tell the registry operator</a> within 30 days. It cannot move again before then.</p>` : ""}`,
    { user },
  );
}

function approval(transfer, recent) {
  const ready = transfer.proven && recent;
  return `${contents(transfer)}
    <h2>If you approve</h2>
    <ul><li>${transfer.published ? "It becomes yours after 7 days, unless one of you stops it." : "It becomes yours at once."}</li>
      <li>Everybody else loses access. You can publish after you put the organization's new id into your repository.</li>
      ${transfer.tokens.length ? `<li>These tokens of yours work for all your organizations, so they will work here too: ${transfer.tokens.map(escape).join(", ")}.</li>` : ""}</ul>
    ${ready
      ? button("/transfers/approve", { id: transfer.id }, "Approve")
      : `<p>${transfer.proven ? "" : `First <a href="/orgs">show that ${code(transfer.org)} is yours</a>. `}You need a sign-in
           from the last 10 minutes too. Then come back here.</p>
         <p><a class="button" href="/login?to=transfers">Sign in again</a></p>`}`;
}

const contents = ({ packages, members }) =>
  `<h2>Packages</h2>${packages.length ? `<ul>${packages.map((name) => `<li><code>${escape(name)}</code></li>`).join("")}</ul>` : "<p>None.</p>"}
   <h2>Members now</h2>${table(["Name", "Role"], members.map(({ login, role }) => `<tr><td>${escape(login)}</td><td>${escape(role)}</td></tr>`))}`;
