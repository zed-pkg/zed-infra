/** The pages about who belongs to an org. */

import { canManage, INVITE_ROLES, INVITE_SECONDS, ROLES } from "../../shared/org-members.js";
import { orgName } from "../../shared/package-segment.js";
import { inviteHref } from "../../shared/invite-mail.js";
import { day, escape, hidden, page, table } from "./pages.js";

const code = (org) => `<code>${escape(orgName(org))}</code>`;
const as = (role) => (role === "member" ? "a member" : `an ${role}`);
const button = (action, fields, label) => `<form method="post" action="${action}">${hidden(fields)}<button>${label}</button></form>`;
const options = (roles, chosen) => roles.map((role) => `<option${role === chosen ? " selected" : ""}>${role}</option>`).join("");

const WHAT_ROLES_DO = `<ul><li>A <strong>member</strong> publishes packages, and withdraws and restores versions.</li>
  <li>An <strong>admin</strong> also invites and removes members.</li>
  <li>An <strong>owner</strong> also invites and removes admins, changes roles, and moves packages. There can be any number of owners, and there is always one.</li></ul>`;

/** Part of the page of an org. `found` is from `membersOf`, and `me` is the id of the person who looks. */
export function membersSection(org, me, { role: own, members, invites }) {
  const rows = members.map(({ id, login, role }) => {
    const self = id === me;
    const change = own === "owner"
      ? `<form method="post" action="/members/role">${hidden({ org, member: id })}<select name="role" aria-label="Role of ${escape(login)}">${options(ROLES, role)}</select> <button>Change</button></form>`
      : escape(role);
    const remove = self || canManage(own, role) ? button("/members/remove", { org, member: id }, self ? "Leave" : "Remove") : "";
    return `<tr><td>${escape(login)}${self ? " (you)" : ""}</td><td>${change}</td><td>${remove}</td></tr>`;
  });
  const waiting = invites.map(
    ({ id, email, role, expires_at: until }) => `<tr><td>${escape(email)}</td><td>${escape(role)}</td><td>${day(until)}</td>
      <td><a href="/invites/${escape(id)}">Link</a></td><td>${canManage(own, role) ? button("/members/uninvite", { org, invite: id }, "Take back") : ""}</td></tr>`,
  );
  const roles = INVITE_ROLES.filter((role) => canManage(own, role));
  return `<h2 id="members">Members</h2>${table(["Name", "Role", ""], rows)}
    ${waiting.length ? `<h3>Invited</h3>${table(["Email", "As", "Until", "Page", ""], waiting)}` : ""}
    ${roles.length ? `<h3>Invite somebody</h3>
      <form method="post" action="/members/invite">${hidden({ org })}
        <label>Email <input type="email" name="email" required maxlength="254" autocomplete="off"></label>
        <label>As <select name="role">${options(roles, "member")}</select></label><button>Invite</button></form>` : ""}
    <details><summary>What each role may do</summary>${WHAT_ROLES_DO}</details>`;
}

export function invitedPage(user, org, { id, email, role }, mailed, site) {
  return page(
    mailed ? "Invitation sent" : "Invitation ready",
    `<p>${mailed
      ? `We wrote to <strong>${escape(email)}</strong>.`
      : `We could not send a message to <strong>${escape(email)}</strong>, so please pass on this address yourself:`}</p>
     ${mailed ? "" : `<pre>${escape(inviteHref(site, id))}</pre>`}
     <p>They can join ${code(org)} as ${as(role)} within ${INVITE_SECONDS / 86400} days, with an account that has this email address. Nobody else can use the invitation.</p>
     <p><a href="/orgs/${escape(org)}#members">Back to the organization</a></p>`,
    { user },
  );
}

/** Shown on every page until the person answers. */
export const inviteNotices = (rows) =>
  rows.map(({ id, org, role }) => `<p class="notice">You are invited to join ${code(org)} as ${as(role)}. <a href="/invites/${escape(id)}">Look at it</a></p>`).join("");

export function invitePage(user, { id, org, role, email, verified, expires_at: until, from_login: from }) {
  return page(
    `Join ${orgName(org)}?`,
    `<p><strong>${escape(from)}</strong> invites <strong>${escape(email)}</strong> to join ${code(org)} as ${as(role)}. You can answer until ${day(until)}.</p>
     <p>${verified ? "Its owner has shown that this name is theirs." : "Nobody has shown whose name this is, so check with the person who invites you."}</p>
     ${WHAT_ROLES_DO}
     <p>Tokens of yours that work for all your organizations will work there too. The other members see your username.</p>
     <div class="buttons">${button("/invites/accept", { id }, `Join as ${as(role)}`)}${button("/invites/decline", { id }, "Decline")}</div>`,
    { user },
  );
}

/** For somebody who is not signed in. It says nothing about the invitation, not even whether there is one. */
export const signInToAnswer = () =>
  page(
    "An invitation to an organization",
    `<p>Sign in to an account with the email address that the invitation was sent to. You then see it at the top of every page, and can come back to this one.</p>
     <p class="buttons"><a class="button" href="/login">Sign in</a> <a class="button" href="/signup">Sign up</a></p>`,
    { open: true },
  );

export const notForYou = (user) =>
  page(
    "No such invitation",
    `<p>It has ended, or it was sent to an email address that this account does not have. If you have that address, <a href="/account#emails">add it to your account</a>,
       or sign in to the account that has it.</p>`,
    { user, status: 404 },
  );
