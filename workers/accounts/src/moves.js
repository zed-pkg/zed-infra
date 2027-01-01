/** Moving a package to another name, on app.zpkg.net. The rules are in shared/package-moves.js. */

import { isPackageCoordinate, parsePackageName } from "../../shared/package-segment.js";
import { BUSY, withOrgLock } from "../../shared/org-lock.js";
import { approveMove, endMove, moveFor, ownsPackage, reopenPackage, startMove } from "../../shared/package-moves.js";
import { movePage, newMovePage } from "./move-pages.js";
import { packageHref, problem, redirect } from "./pages.js";

const REFUSALS = {
  not_an_owner: "Only an owner of its organization can do this.",
  already_moved: "This package has moved already.",
  nothing_published: "Nothing was published under this name, so there is nothing to move. Publish under the new name instead.",
  move_open: "This package already has an open move. Stop it first.",
  same_name: "That is the name it has now.",
  no_such_org: "Nobody has claimed the organization in that name. Claim it first, or check the spelling.",
  name_not_free: "That name is not free. Another package there has almost the same name, or has moved away from it.",
  too_many_moves: "You have started as many moves as you may in one day. Try again tomorrow.",
  no_such_move: "This move has ended, or it belongs to organizations that you do not own.",
  no_longer_possible: "This move is no longer possible. The person who started it may have left, or the new name was taken.",
  org_busy: "Somebody is publishing to this organization right now. Try again in a minute.",
};

const refused = (user, error, back, status = 409) => problem("Nothing was changed", REFUSALS[error], back, user, status);

/** The package that the form or address names, if this person may move it. */
async function ownPackage(env, user, fields) {
  const [org, name] = ["org", "name"].map((field) => fields?.get(field));
  return isPackageCoordinate(org, name) && (await ownsPackage(env.DB, user.id, org, name)) ? { org, name } : null;
}

export async function ask({ env, url, user, recent }) {
  const from = await ownPackage(env, user, url.searchParams);
  return from ? newMovePage(user, from, await recent()) : refused(user, "not_an_owner", "/", 403);
}

export async function start({ env, form, user, recent }) {
  if (!(await recent())) return signInAgain(user);
  const from = await ownPackage(env, user, form);
  if (!from) return refused(user, "not_an_owner", "/", 403);
  const back = `/moves/new?${new URLSearchParams(from)}`;
  const to = parsePackageName(String(form.get("to") ?? "").trim());
  if (!to) return problem("Nothing was changed", "Write the whole new name, such as @acme.net.http or com.acme.net.http.", back, user);
  // If both orgs are theirs, it moves here and now.
  const result = await withOrgLock(env, from.org, "exclusive", () => startMove(env.DB, user.id, from, to));
  if (result === BUSY) return refused(user, "org_busy", back, 503);
  return result.error ? refused(user, result.error, back) : redirect(`/moves/${result.id}`);
}

export async function show({ env, user, params, recent }) {
  const move = await moveFor(env.DB, user.id, params.id);
  return move ? movePage(user, move, await recent()) : refused(user, "no_such_move", "/", 404);
}

/** Nothing moves before the waiting time is over, so this needs no lock. */
export async function approve({ env, form, user, recent }) {
  if (!(await recent())) return signInAgain(user);
  const id = String(form?.get("id") ?? "");
  const result = await approveMove(env.DB, user.id, id);
  return result.error ? refused(user, result.error, "/") : redirect(`/moves/${id}`);
}

/** Needs no new sign-in: stopping must be easy. */
export async function end({ env, form, user }) {
  const id = String(form?.get("id") ?? "");
  return (await endMove(env.DB, user.id, id)) ? redirect(`/moves/${id}`) : refused(user, "no_such_move", "/");
}

export async function reopen({ env, form, user }) {
  const [org, name] = ["org", "name"].map((field) => form?.get(field));
  if (!isPackageCoordinate(org, name) || !(await reopenPackage(env.DB, user.id, org, name))) return refused(user, "not_an_owner", "/", 403);
  return redirect(packageHref(org, name));
}

const signInAgain = (user) =>
  problem("Sign in again first", "This step needs a sign-in from the last 10 minutes. Sign in again, then come back to this package.", "/login", user, 403);
