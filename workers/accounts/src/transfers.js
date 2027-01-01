/** Handing an org to somebody else, on app.zpkg.net. The rules are in shared/org-transfers.js. */

import { isOrg } from "../../shared/package-segment.js";
import { BUSY, withOrgLock } from "../../shared/org-lock.js";
import { approveTransfer, endTransfer, offerOf, startTransfer, transferFor, transfersOf } from "../../shared/org-transfers.js";
import { accountNamed, cleanUsername } from "../../shared/usernames.js";
import { problem, redirect } from "./pages.js";
import { confirmPage, namePage, transferPage, transfersPage } from "./transfer-pages.js";

const REFUSALS = {
  not_an_owner: "Only an owner of the organization can do this.",
  operator_only: "The registry operator gave this name, so only the operator can hand it on.",
  already_yours: "That is your own account.",
  transfer_open: "This organization already has an open transfer. Cancel it first.",
  transferred_recently: "This organization changed hands less than 30 days ago, so it has to stay where it is for now.",
  too_many_transfers: "You have started as many transfers as you may in one day. Try again tomorrow.",
  no_such_transfer: "This transfer has ended, or it was meant for somebody else.",
  no_longer_offered: "The person who started this can no longer hand the organization on.",
  too_many_orgs: "You already hold as many organizations as one person may.",
  org_unproven: "First show that the name is yours.",
  org_busy: "Somebody is publishing to this organization right now. Try again in a minute.",
};

const refused = (user, error, back, status = 409) => problem("Nothing was changed", REFUSALS[error], back, user, status);

export async function list({ env, user }) {
  return transfersPage(user, await transfersOf(env.DB, user.id));
}

export async function show({ env, user, params, recent }) {
  const transfer = await transferFor(env.DB, user.id, params.id);
  return transfer ? transferPage(user, transfer, await recent()) : refused(user, "no_such_transfer", "/transfers", 404);
}

/** Step 1: whom? */
export async function name({ env, url, user, recent }) {
  const org = url.searchParams.get("org");
  const offer = isOrg(org) && (await offerOf(env.DB, user.id, org));
  return offer ? namePage(user, offer, await recent()) : refused(user, "not_an_owner", "/orgs", 403);
}

/** Step 2: show who that is and what they get. Changes nothing. */
export async function confirm({ env, form, user }) {
  const org = form?.get("org");
  const offer = isOrg(org) && (await offerOf(env.DB, user.id, org));
  if (!offer) return refused(user, "not_an_owner", "/orgs", 403);
  const person = await accountNamed(env.DB, cleanUsername(form.get("username")));
  return person ? confirmPage(user, offer, person) : unknownPerson(user, org);
}

/** Step 3. A username never goes to another account, so this is the one from step 2. */
export async function start({ env, form, user, recent }) {
  if (!(await recent())) return signInAgain(user);
  const org = form?.get("org");
  if (!isOrg(org)) return refused(user, "not_an_owner", "/orgs", 403);
  const person = await accountNamed(env.DB, cleanUsername(form.get("username")));
  if (!person) return unknownPerson(user, org);
  const result = await startTransfer(env.DB, user.id, org, { provider: "zpkg", subject: person.id, login: person.username });
  return result.error ? refused(user, result.error, `/orgs/${org}`) : redirect(`/transfers/${result.id}`);
}

export async function approve({ env, form, user, recent }) {
  if (!(await recent())) return signInAgain(user);
  const id = String(form?.get("id") ?? "");
  const transfer = await transferFor(env.DB, user.id, id);
  if (!transfer) return refused(user, "no_such_transfer", "/transfers");
  // An org without versions changes hands here and now.
  const result = await withOrgLock(env, transfer.org, "exclusive", () => approveTransfer(env.DB, user.id, id));
  if (result === BUSY) return refused(user, "org_busy", `/transfers/${id}`, 503);
  return result.error ? refused(user, result.error, "/transfers") : redirect(`/transfers/${id}`);
}

/** Needs no new sign-in: stopping must be easy. */
export async function end({ env, form, user }) {
  const id = String(form?.get("id") ?? "");
  return (await endTransfer(env.DB, user.id, id)) ? redirect(`/transfers/${id}`) : refused(user, "no_such_transfer", "/transfers");
}

const unknownPerson = (user, org) =>
  problem("Nobody was found", "No account here has that username. The other person sees theirs under \"Account\".", `/transfers/new?org=${org}`, user);

const signInAgain = (user) =>
  problem("Sign in again first", "This step needs a sign-in from the last 10 minutes.", "/login?to=transfers", user, 403);
