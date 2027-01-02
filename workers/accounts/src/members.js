/** Who belongs to an org, on app.zpkg.net. The rules are in shared/org-members.js. */

import { inviteHref, mailInvite } from "../../shared/invite-mail.js";
import { acceptInvite, cancelInvite, changeRole, declineInvite, invite, inviteTo, MEMBER_REFUSALS, membersOf, removeMember } from "../../shared/org-members.js";
import { isOrg } from "../../shared/package-segment.js";
import { invitedPage, invitePage, notForYou, signInToAnswer } from "./member-pages.js";
import { problem, redirect } from "./pages.js";

const pageOf = (org) => `/orgs/${encodeURIComponent(org)}#members`;
const refused = (user, error, back) => problem("Nothing was changed", MEMBER_REFUSALS[error][1], back, user, MEMBER_REFUSALS[error][0]);

/** For changes by somebody in the org. A stolen cookie must not be enough, because a new owner can take everything. */
const change = (work) => async (context) => {
  const { form, user, recent } = context;
  const org = form?.get("org");
  if (!isOrg(org)) return refused(user, "not_an_org_member", "/orgs");
  if (!(await recent())) return problem("Sign in again first", "This step needs a sign-in from the last 10 minutes.", "/login?to=orgs", user, 403);
  return work({ ...context, org, field: (name) => String(form.get(name) ?? "") });
};
const answerFor = (user, org, error, next = pageOf(org)) => (error ? refused(user, error, pageOf(org)) : redirect(next));

export const ask = change(async ({ env, user, org, field }) => {
  const made = await invite(env.DB, user.id, org, { email: field("email"), role: field("role") });
  if (made.error) return refused(user, made.error, pageOf(org));
  return invitedPage(user, org, made, await mailInvite(env, env.PUBLIC_URL, made, org), env.PUBLIC_URL);
});

export const takeBack = change(async ({ env, user, org, field }) => answerFor(user, org, await cancelInvite(env.DB, user.id, org, field("invite"))));
export const setRole = change(async ({ env, user, org, field }) => answerFor(user, org, await changeRole(env.DB, user.id, org, field("member"), field("role"))));

export const remove = change(async ({ env, user, org, field }) => {
  const id = field("member");
  // Whoever has left cannot see the page of the org any more.
  return answerFor(user, org, await removeMember(env.DB, user.id, org, id), id === user.id ? "/orgs" : undefined);
});

export async function show({ env, user, params }) {
  if (!user) return signInToAnswer();
  const found = await inviteTo(env.DB, user.id, params.id);
  if (!found) return (await ownInvite(env, user, params.id)) ?? notForYou(user);
  return found.own_role === null ? invitePage(user, found) : redirect(pageOf(found.org));
}

/** Whoever can invite sees the address to pass on again. */
async function ownInvite(env, user, id) {
  const row = await env.DB.prepare("SELECT org FROM org_invites WHERE id = ?").bind(id).first();
  const made = row && (await membersOf(env.DB, user.id, row.org))?.invites.find((one) => one.id === id);
  return made ? problem("This invitation is for somebody else", `Pass on this address to ${made.email}: ${inviteHref(env.PUBLIC_URL, id)}`, pageOf(row.org), user, 200) : null;
}

/** Joining needs no new sign-in: it gives nothing away. */
export async function accept({ env, form, user }) {
  const result = await acceptInvite(env.DB, user.id, String(form?.get("id") ?? ""));
  return result.error ? refused(user, result.error, "/orgs") : redirect(pageOf(result.org));
}

export async function decline({ env, form, user }) {
  return (await declineInvite(env.DB, user.id, String(form?.get("id") ?? ""))) ? redirect("/orgs") : refused(user, "no_such_invite", "/orgs");
}
