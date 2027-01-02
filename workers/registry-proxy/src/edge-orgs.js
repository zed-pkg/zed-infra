/**
 * What a token may change about an org and where its packages live:
 *
 *   GET    /v1/orgs/<org>/members
 *   PUT    /v1/orgs/<org>/members/<username>   { "role": "owner" | "admin" | "member" }
 *   DELETE /v1/orgs/<org>/members/<username>
 *   POST   /v1/orgs/<org>/invites              { "email": "...", "role": "admin" | "member" }
 *   DELETE /v1/orgs/<org>/invites/<id>
 *   POST   /v1/packages/<org>/<name>/move      { "to": "@org.project.name" }
 *   DELETE /v1/packages/<org>/<name>/move      stops a move, or opens the old name again
 *
 * The token needs the permission, and its person the role. The MCP server uses
 * these too, with the token that it was given.
 */

import { authenticate, refuseScope } from "../../shared/edge-publish.js";
import { inviteHref, mailInvite } from "../../shared/invite-mail.js";
import { BUSY, withOrgLock } from "../../shared/org-lock.js";
import { cancelInvite, changeRole, invite, memberNamed, membersOf, MEMBER_REFUSALS, removeMember } from "../../shared/org-members.js";
import { endMove, MOVE_REFUSALS, openMove, ownsPackage, reopenPackage, startMove } from "../../shared/package-moves.js";
import { isOrg, isPackageCoordinate, packageName, parsePackageName } from "../../shared/package-segment.js";

const SITE = "https://app.zpkg.net";

const refuse = (status, error, detail) => ({ status, body: { error, detail } });
const memberRefusal = (error) => refuse(MEMBER_REFUSALS[error][0], error, MEMBER_REFUSALS[error][1]);
const moveRefusal = (error) => refuse(error === "not_an_owner" ? 403 : error === "org_busy" ? 503 : 409, error, MOVE_REFUSALS[error]);
const done = (body) => ({ status: 200, body });

/** `{ userId }` of a token that has one of these permissions and works for `org`, or `{ refused }`. */
async function personFor(request, env, org, scopes) {
  const principal = await authenticate(request, env);
  if (!principal) return { refused: refuse(401, "unauthorized", "this needs a token") };
  if (principal.operator) return { refused: refuse(403, "forbidden", "this needs the token of a person") };
  if (!scopes.some((scope) => principal.scopes.includes(scope))) return { refused: refuseScope(scopes[0]) };
  if (principal.tokenOrg !== null && principal.tokenOrg !== org) return { refused: refuse(403, "not_an_org_member", `this token is not for ${org}`) };
  return principal;
}

const ANY = ["orgs:modify", "orgs:admin"];
/** Members can be managed with either permission, and everybody else only with the larger one. */
const scopesFor = (role) => (role === "member" ? ANY : ["orgs:admin"]);
const readBody = async (request) => (await request.json().catch(() => null)) ?? {};

async function members(request, env, [org]) {
  const { refused, userId } = await personFor(request, env, org, ANY);
  if (refused) return refused;
  const found = await membersOf(env.DB, userId, org);
  if (!found) return memberRefusal("not_an_org_member");
  return done({
    org,
    your_role: found.role,
    members: found.members.map(({ username, login, role }) => ({ username: username ?? login, role })),
    invites: found.invites.map(({ id, email, role, expires_at: until }) => ({ id, email, role, expires_at: new Date(until * 1000).toISOString() })),
  });
}

async function invites(request, env, [org]) {
  const body = await readBody(request);
  const role = body.role ?? "member";
  const { refused, userId } = await personFor(request, env, org, scopesFor(role));
  if (refused) return refused;
  const made = await invite(env.DB, userId, org, { email: body.email, role });
  if (made.error) return memberRefusal(made.error);
  const mailed = await mailInvite(env, SITE, made, org);
  return { status: 201, body: { ...made, mailed, page: inviteHref(SITE, made.id) } };
}

async function inviteGone(request, env, [org, id]) {
  const { refused, userId } = await personFor(request, env, org, ANY);
  if (refused) return refused;
  const error = await cancelInvite(env.DB, userId, org, id);
  return error ? memberRefusal(error) : done({ org, cancelled: id });
}

async function member(request, env, [org, username]) {
  const removing = request.method === "DELETE";
  // Before anything about the org is looked up for a stranger.
  const first = await personFor(request, env, org, removing ? ANY : ["orgs:admin"]);
  if (first.refused) return first.refused;
  const { userId, scopes } = first;
  if ((await membersOf(env.DB, userId, org)) === null) return memberRefusal("not_an_org_member");
  const target = await memberNamed(env.DB, org, username);
  if (!target) return memberRefusal("no_such_member");
  if (removing) {
    const leaving = target.id === userId;
    if (!leaving && !scopesFor(target.role).some((scope) => scopes.includes(scope))) return refuseScope("orgs:admin");
    const error = await removeMember(env.DB, userId, org, target.id);
    return error ? memberRefusal(error) : done({ org, removed: username });
  }
  const { role } = await readBody(request);
  const error = await changeRole(env.DB, userId, org, target.id, role);
  return error ? memberRefusal(error) : done({ org, username, role });
}

async function move(request, env, [org, name]) {
  const principal = await personFor(request, env, org, ["packages:admin"]);
  if (principal.refused) return principal.refused;
  const { userId, tokenOrg } = principal;
  if (!(await ownsPackage(env.DB, userId, org, name))) return moveRefusal("not_an_owner");
  if (request.method === "DELETE") {
    const open = await openMove(env.DB, org, name);
    const changed = open ? await endMove(env.DB, userId, open) : await reopenPackage(env.DB, userId, org, name);
    return changed ? done({ package: packageName(org, name), moved_to: null }) : moveRefusal("no_such_move");
  }
  const { to: wanted } = await readBody(request);
  const to = typeof wanted === "string" ? parsePackageName(wanted.trim()) : null;
  if (!to) return refuse(422, "invalid_name", "write the whole new name in `to`, such as @acme.net.http or com.acme.net.http");
  if (tokenOrg !== null && to.org !== tokenOrg) return refuse(403, "not_an_org_member", `this token is not for ${to.org}`);
  const result = await withOrgLock(env, org, "exclusive", () => startMove(env.DB, userId, { org, name }, to));
  if (result === BUSY) return moveRefusal("org_busy");
  if (result.error) return moveRefusal(result.error);
  const waiting = (await openMove(env.DB, org, name)) !== null;
  return done({ package: packageName(org, name), moved_to: packageName(to.org, to.name), done: !waiting, page: `${SITE}/moves/${result.id}` });
}

const OPERATIONS = { org_members: members, org_member: member, org_invites: invites, org_invite: inviteGone, package_move: move };

/** `{ status, body }`, or null when it is not one of these. */
export async function handleOrgOperation(request, env, routeName, pathname) {
  const operation = Object.hasOwn(OPERATIONS, routeName ?? "") && OPERATIONS[routeName];
  if (!operation) return null;
  const [, , kind, org, more, last] = pathname.replace(/\/+$/, "").split("/");
  const known = kind === "packages" ? isPackageCoordinate(org, more) : isOrg(org);
  return known ? operation(request, env, kind === "packages" ? [org, more] : [org, last]) : refuse(404, "not_found", "no such name");
}
