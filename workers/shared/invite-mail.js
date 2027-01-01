/** The message that an invitation sends. Both the website and the registry can make one. */

import { INVITE_SECONDS } from "./org-members.js";
import { orgName } from "./package-segment.js";

export const inviteHref = (site, id) => `${site}/invites/${id}`;

/**
 * Returns whether it was sent. If not, the invitation is still good: the
 * person sees it after signing in, and whoever made it can pass on the address.
 */
export async function mailInvite(env, site, { id, email, role }, org) {
  if (!env.DOMAIN_MAIL_FROM || !env.EMAIL) return false;
  try {
    await env.EMAIL.send({
      to: email,
      from: { email: env.DOMAIN_MAIL_FROM, name: "zpkg" },
      subject: `Invitation to ${orgName(org)} on zpkg`,
      text: message(site, id, role, org),
    });
    return true;
  } catch (error) {
    console.error("invitation mail failed", error.code ?? error);
    return false;
  }
}

/** It does not name who invites, because people choose their own names, and those could say anything. */
const message = (site, id, role, org) => `Somebody in the organization ${orgName(org)} invites you to join it as ${role === "admin" ? "an admin" : "a member"}.
zpkg is a registry for software packages.

To answer, open this page and sign in to an account with this email address:

${inviteHref(site, id)}

The invitation works for ${INVITE_SECONDS / 86400} days. If you do not know about this, do nothing. Nobody is added without agreeing.
`;
