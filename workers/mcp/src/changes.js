/**
 * Tools that change something, for a token with `mcp:write`. Each is offered
 * only if the token also has the permission for it.
 *
 * Nothing is decided here. A tool sends the person's own token to the
 * registry's public routes, which check the permission, the organization that
 * the token is for and the person's role, as they do for any program.
 */

import { z } from "zod";

import { isOrg, packageName } from "../../shared/package-segment.js";
import { parseName } from "./catalogue.js";

const REGISTRY = "https://registry.zpkg.net/v1";
const text = z.string();
const NAME = z.string().max(220).describe("The full name of the package, such as @org.project.name");
const ORG = z.string().trim().min(1).max(214).describe("The organization, such as @org, or com.example");
const USERNAME = z.string().trim().regex(/^@?[a-z0-9-]{3,30}$/).describe("Their zpkg username");
const INVITE_ROLE = z.enum(["member", "admin"]);
const ROLE = z.enum(["owner", "admin", "member"]);

/** What the registry said no to, in its own words. */
class Refused extends Error {}

const orgIn = (typed) => {
  const org = typed.replace(/^@/, "");
  if (!isOrg(org)) throw new Refused("That is not an organization name. Write it as @org.");
  return org;
};
const packageIn = (typed) => {
  const found = parseName(typed);
  if (!found) throw new Refused("That is not a package name. Write it as @org.project.name.");
  return found;
};

/** `add(name, title, description, input, output, run, annotations)` registers a tool, and `run` returns what it shows. */
export function addChanges(add, env, { scopes, secret }) {
  if (!scopes.includes("mcp:write")) return;
  const ask = async (method, path, body) => {
    const response = await env.REGISTRY.fetch(`${REGISTRY}${path}`, {
      method,
      headers: { authorization: `Bearer ${secret}`, ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    const answer = await response.json();
    if (response.status >= 500) throw new Error(`the registry answered ${response.status}`);
    if (!response.ok) throw new Refused(answer.detail ?? answer.error);
    return answer;
  };
  const tool = (needs, name, title, description, input, output, run, { reads = false, destroys = true } = {}) => {
    if (!needs.some((scope) => scopes.includes(scope))) return;
    add(name, title, description, input, output, run, { readOnlyHint: reads, destructiveHint: destroys, idempotentHint: reads, openWorldHint: !reads });
  };
  const anyOrgScope = ["orgs:modify", "orgs:admin"];

  tool(
    ["packages:modify"],
    "set_version_withdrawn",
    "Withdraw or restore a version",
    "Withdraw one version of a package, so that new installs do not choose it, or restore it. Projects that have it in their lockfile keep it.",
    { name: NAME, version: z.string().min(1).max(128), withdrawn: z.boolean().describe("true withdraws it, false restores it") },
    { name: text, version: text, withdrawn: z.boolean() },
    async ({ name: typed, version, withdrawn }) => {
      const { org, name } = packageIn(typed);
      await ask("POST", `/packages/${org}/${name}/versions/${encodeURIComponent(version)}/yank`, { yanked: withdrawn });
      return { name: packageName(org, name), version, withdrawn };
    },
  );
  tool(
    ["packages:admin"],
    "move_package",
    "Move a package to another name",
    "Give a package another name. The old one takes no new versions and points to the new one. If somebody else owns the new organization, they have to agree first.",
    { name: NAME, to: z.string().max(220).describe("The whole new name, such as @org.project.name") },
    { package: text, moved_to: text, done: z.boolean().describe("false while an owner of the new organization has to agree"), page: text },
    async ({ name: typed, to }) => {
      const { org, name } = packageIn(typed);
      return ask("POST", `/packages/${org}/${name}/move`, { to });
    },
  );
  tool(
    ["orgs:create"],
    "claim_organization",
    "Claim an organization",
    "Claim a new organization name. The person must have shown on the website, within the last hour, that the name is theirs.",
    { name: ORG },
    { organization: text, page: text },
    async ({ name }) => {
      const { slug } = await ask("POST", "/orgs", { slug: orgIn(name) });
      return { organization: slug, page: `${env.SITE_URL}/orgs/${slug}` };
    },
    { destroys: false },
  );
  tool(
    anyOrgScope,
    "list_members",
    "List the members of an organization",
    "Show who belongs to one of the person's organizations, their roles, and open invitations.",
    { organization: ORG },
    {
      org: text,
      your_role: ROLE,
      members: z.array(z.object({ username: text, role: ROLE })),
      invites: z.array(z.object({ id: text, email: text, role: INVITE_ROLE, expires_at: text })),
    },
    async ({ organization }) => ask("GET", `/orgs/${orgIn(organization)}/members`),
    { reads: true, destroys: false },
  );
  tool(
    anyOrgScope,
    "invite_member",
    "Invite somebody to an organization",
    "Invite a person by email. Use only an address that the user gave you. They join when they accept, with an account that has this address.",
    { organization: ORG, email: z.string().max(254), role: INVITE_ROLE.default("member") },
    { id: text, email: text, role: INVITE_ROLE, mailed: z.boolean().describe("false when the user has to pass on the page themselves"), page: text },
    async ({ organization, email, role }) => ask("POST", `/orgs/${orgIn(organization)}/invites`, { email, role }),
    { destroys: false },
  );
  tool(
    anyOrgScope,
    "remove_member",
    "Remove somebody from an organization",
    "Take a person out of an organization. They lose access at once.",
    { organization: ORG, username: USERNAME },
    { org: text, removed: text },
    async ({ organization, username }) => ask("DELETE", `/orgs/${orgIn(organization)}/members/${username.replace(/^@/, "")}`),
  );
  tool(
    ["orgs:admin"],
    "change_member_role",
    "Change somebody's role",
    "Make a person in an organization an owner, an admin or a member. An owner can do everything, also remove the others.",
    { organization: ORG, username: USERNAME, role: ROLE },
    { org: text, username: text, role: ROLE },
    async ({ organization, username, role }) => ask("PUT", `/orgs/${orgIn(organization)}/members/${username.replace(/^@/, "")}`, { role }),
  );
}

export const refusalIn = (error) => (error instanceof Refused ? error.message : null);
