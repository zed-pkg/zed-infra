/**
 * app.zpkg.net: sign in, then manage packages, organizations and tokens.
 * auth.zpkg.net is the older address and only leads here.
 *
 * There are no passwords. People sign in with GitHub, GitLab, Google or
 * others, and a verified email address leads to all accounts that have it
 * (sign-in.js). Then a code from an authenticator app lets them in
 * (second-factor.js). A passkey does both at once (passkeys.js). To claim a name they show a domain and an account of that name
 * (domains.js, providers.js).
 *
 * This Worker cannot write packages. It asks the registry Worker, which
 * decides for itself whether the person may.
 *
 * Anybody can look at published packages and their orgs (public-pages.js).
 */

import { siteGate } from "../../shared/traffic.js";
import {
  accountOverview,
  createToken,
  freshProofs,
  memberRole,
  orgOfUser,
  packageOfUser,
  PACKAGES_PER_PAGE,
  packagesOfUser,
  revokeToken,
  sessionUser,
  WITH_CODE,
} from "../../shared/registry-db.js";
import { hasEmail, parseEmail } from "../../shared/account-emails.js";
import { setFirstContact } from "../../shared/org-privacy.js";
import { isOrg, isPackageCoordinate } from "../../shared/package-segment.js";
import { scanOf } from "../../shared/version-scans.js";
import { finishTransfers, holdTransfers, noticesFor, signedInWithin } from "../../shared/org-transfers.js";
import { lostInbox } from "../../shared/lost-inbox.js";
import { finishMoves, moveNotices } from "../../shared/package-moves.js";
import { invitesTo, membersOf } from "../../shared/org-members.js";
import { chosenScopes, POWERFUL_SCOPES } from "../../shared/token-scopes.js";
import { MAX_COMMENT_LENGTH, newestComments } from "../../shared/release-comments.js";
import { isOperator } from "../../shared/org-codes.js";
import { orgKeys } from "../../shared/org-keys.js";
import { forgetExpired } from "../../shared/cli-requests.js";
import { withOrgLock } from "../../shared/org-lock.js";
import * as cli from "./cli.js";
import * as codes from "./codes.js";
import { readCookie, SESSION_COOKIE } from "./cookies.js";
import { saveIcon, showIcon } from "./icon-pages.js";
import { logosOf } from "./logos.js";
import { checkCode, checkRecord, sendCode, showRecord } from "./domains.js";
import { askToStop, confirmChange, startChange, stopLost } from "./emails.js";
import {
  newTokenPage,
  notClaimedPage,
  orgPage,
  orgsPage,
  packageHref,
  packagePage,
  packagesPage,
  page,
  problem,
  redirect,
  tokensPage,
} from "./pages.js";
import * as members from "./members.js";
import * as moves from "./moves.js";
import { dropPasskey, passkeyLogin, passkeySignIn, savePasskey, startPasskey } from "./passkeys.js";
import { providersFor } from "./providers.js";
import { mcpPage } from "./mcp-page.js";
import { showFiles } from "./package-files.js";
import * as keys from "./keys.js";
import * as open from "./public-pages.js";
import { publishForm, sendToRegistry } from "./publish.js";
import * as releases from "./releases.js";
import * as settings from "./settings.js";
import { account, callback, choose, chosen, connect, createAccount, login, logout, pickAvatar, pickUsername, show, signup, username, welcome } from "./sign-in.js";
import * as factor from "./second-factor.js";
import { ICON_ROUTES } from "./site-icon.js";
import * as transfers from "./transfers.js";

const MAX_FORM_BYTES = 4096;
/** A comment of the full length, when each character takes 12 bytes in a form. */
const MAX_COMMENT_BYTES = 12 * MAX_COMMENT_LENGTH + MAX_FORM_BYTES;
/** How long ago somebody may have signed in to hand over an org or to add a way to sign in. */
const RECENT_SECONDS = 600;
const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Handing over orgs is off unless this says so. Off also holds transfers that are under way. */
const transfersOn = (env) => env.TRANSFERS_ENABLED === "true";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Publish requests retain their existing authorization and upload policy.
    const publishing = request.method === "POST" && url.pathname === "/publish";
    if (!publishing) {
      const blocked = await siteGate(request, env, url);
      if (blocked) return blocked;
    }
    if (url.origin !== env.PUBLIC_URL) return toSite(url, env);
    const route = findRoute(request.method, url.pathname);
    if (!route) return page("Not found", "<p>There is nothing here.</p>", { status: 404 });
    // A program has no cookies, and these look at none.
    if (route.program) return answerProgram(route, request, env);
    // Browsers send Origin on every form post, so this stops another site
    // from posting with the visitor's cookie.
    if (request.method === "POST" && request.headers.get("origin") !== env.PUBLIC_URL) {
      return page("Refused", "<p>This form was sent from another site.</p>", { status: 403 });
    }
    try {
      const user = await sessionUser(env.DB, readCookie(request, SESSION_COOKIE));
      if (user) {
        const blocked = await siteGate(request, env, url, user);
        if (blocked) return blocked;
      }
      if (route.signedIn && !user) return redirect("/");
      if (route.transfers && !transfersOn(env)) return notYours(user);
      if (user) {
        [user.notices, user.moves, user.lostInbox, user.invites] = await Promise.all([
          transfersOn(env) ? noticesFor(env.DB, user.id) : [],
          moveNotices(env.DB, user.id),
          lostInbox(env.DB, user.id),
          invitesTo(env.DB, user.id),
        ]);
      }
      return await route.handler({ request, env, url, user, params: route.params });
    } catch (error) {
      console.error("accounts request failed", error);
      return page("Try again shortly", "<p>Something went wrong on our side.</p>", { status: 503 });
    }
  },

  async scheduled(event, env) {
    await forgetExpired(env.DB).run();
    const locked = (org, work) => withOrgLock(env, org, "exclusive", work);
    console.log(`${await finishMoves(env.DB, locked)} packages moved`);
    if (!transfersOn(env)) return holdTransfers(env.DB);
    console.log(`${await finishTransfers(env.DB, locked)} orgs changed hands`);
  },
};

/**
 * The providers return to the address registered with them, which is on the
 * older host. Only two values go along: `code` is useless without the cookie
 * that app.zpkg.net set when the sign-in began.
 */
function toSite(url, env) {
  const [code, state] = ["code", "state"].map((name) => url.searchParams.get(name) ?? "");
  if (url.pathname === "/callback" && /^[\x21-\x7e]{1,4096}$/.test(code) && /^[\w-]{1,256}$/.test(state)) {
    return redirect(`${env.PUBLIC_URL}/callback?${new URLSearchParams({ code, state })}`);
  }
  return redirect(`${env.PUBLIC_URL}/`);
}

async function answerProgram({ handler }, request, env) {
  try {
    return await handler({ request, env });
  } catch (error) {
    console.error("accounts request failed", error);
    return Response.json({ error: "temporarily_unavailable" }, { status: 503 });
  }
}

const PROGRAMS = { ...ICON_ROUTES, "POST /cli/start": cli.start, "POST /cli/token": cli.token };
const OPEN = {
  "GET /": home,
  "GET /login": login,
  "GET /signup": signup,
  "POST /signup": withForm(createAccount),
  "GET /choose": choose,
  "POST /choose": withForm(chosen),
  "GET /verify": factor.verify,
  "POST /verify": withForm(factor.verified),
  "GET /verify/email": factor.askInbox,
  "POST /verify/email": withForm(factor.checkInbox),
  "POST /verify/email/send": withForm(factor.sendToInbox),
  "GET /passkey": passkeyLogin,
  "POST /passkey": withForm(passkeySignIn),
  "GET /cli": cli.show,
  "GET /callback": callback,
  "GET /account/emails/stop": askToStop,
  "POST /account/emails/stop": withForm(stopLost),
  "POST /logout": logout,
  "GET /packages": browse,
  "GET /organizations": browseOrgs,
  "GET /releases": releases.feed,
  "GET /mcp": mcpPage,
};
const SIGNED_IN = {
  "GET /orgs": orgs,
  "POST /orgs": claimOrg,
  "GET /tokens": tokens,
  "POST /tokens": withForm(newToken),
  "POST /tokens/revoke": dropToken,
  "POST /packages/yank": yank,
  "GET /show": show,
  "GET /account": account,
  "POST /account/connect": withForm(connect),
  "POST /account/avatar": withForm(pickAvatar),
  "GET /account/username": username,
  "POST /account/username": withForm(pickUsername),
  "POST /account/emails": withForm(startChange),
  "POST /account/emails/confirm": withForm(confirmChange),
  "POST /cli/allow": withForm(cli.allow),
  "POST /cli/refuse": withForm(cli.refuse),
  "POST /account/passkeys": withForm(startPasskey),
  "POST /account/passkeys/save": withForm(savePasskey),
  "POST /account/passkeys/remove": withForm(dropPasskey),
  "GET /account/authenticator": withForm(factor.replacement),
  "POST /account/authenticator": withForm(factor.startReplacement),
  "POST /account/authenticator/check": withForm(factor.replaced),
  "POST /account/recovery": withForm(factor.renewRecovery),
  "GET /domains": showRecord,
  "POST /domains": withForm(checkRecord),
  "POST /domains/mail": withForm(sendCode),
  "POST /domains/code": withForm(checkCode),
  "GET /codes": codes.list,
  "POST /codes": withForm(codes.issue),
  "POST /codes/cancel": withForm(codes.cancel),
  "POST /codes/use": withForm(codes.use),
  "GET /keys": withForm(keys.show),
  "POST /keys": withForm(keys.add),
  "POST /keys/end": withForm(keys.end),
  "POST /comments": withForm(releases.write, MAX_COMMENT_BYTES),
  "POST /comments/remove": withForm(releases.remove),
  "GET /settings": withForm(settings.show),
  "POST /settings": withForm(settings.save),
  "POST /members/invite": withForm(members.ask),
  "POST /members/uninvite": withForm(members.takeBack),
  "POST /members/role": withForm(members.setRole),
  "POST /members/remove": withForm(members.remove),
  "POST /invites/accept": withForm(members.accept),
  "POST /invites/decline": withForm(members.decline),
  "GET /moves/new": withForm(moves.ask),
  "POST /moves": withForm(moves.start),
  "POST /moves/approve": withForm(moves.approve),
  "POST /moves/end": withForm(moves.end),
  "POST /moves/reopen": withForm(moves.reopen),
  "GET /publish": publishForm,
  "POST /publish": sendToRegistry,
  "POST /icons": saveIcon,
};
const TRANSFERS = {
  "GET /transfers": transfers.list,
  "GET /transfers/new": transfers.name,
  "POST /transfers/check": transfers.confirm,
  "POST /transfers": transfers.start,
  "POST /transfers/approve": transfers.approve,
  "POST /transfers/end": transfers.end,
};

const transferRoute = (handler, params) => ({ signedIn: true, transfers: true, params, handler: withForm(handler) });

/** Gives a handler the posted form, and ways to ask whether the person signed in just now, at all or with a code. */
function withForm(handler, maxBytes) {
  return async (context) =>
    handler({
      ...context,
      form: context.request.method === "POST" ? await readForm(context.request, maxBytes) : null,
      recent: () => signedInWithin(context.env.DB, readCookie(context.request, SESSION_COOKIE), RECENT_SECONDS),
      recentCode: () => signedInWithin(context.env.DB, readCookie(context.request, SESSION_COOKIE), RECENT_SECONDS, WITH_CODE),
    });
}

function findRoute(method, pathname) {
  const key = `${method} ${pathname}`;
  if (Object.hasOwn(PROGRAMS, key)) return { handler: PROGRAMS[key], program: true };
  if (Object.hasOwn(OPEN, key)) return { handler: OPEN[key], signedIn: false };
  if (Object.hasOwn(SIGNED_IN, key)) return { handler: SIGNED_IN[key], signedIn: true };
  if (Object.hasOwn(TRANSFERS, key)) return transferRoute(TRANSFERS[key]);
  if (method !== "GET") return null;
  const [, area, org, name, ...rest] = pathname.split("/");
  if (area === "packages" && rest.join("/") === "files" && isPackageCoordinate(org, name)) {
    return { handler: open.limited(showFiles), signedIn: false, params: { org, name } };
  }
  if (area === "releases" && rest.length === 1 && isPackageCoordinate(org, name)) {
    return { handler: releases.show, signedIn: false, params: { org, name, version: decoded(rest[0]) } };
  }
  if (rest.length > 0) return null;
  if (area === "orgs" && name === undefined && isOrg(org)) {
    return { handler: oneOrg, signedIn: false, params: { org } };
  }
  if (area === "icons" && name === undefined && SHA256.test(org)) return { handler: showIcon, signedIn: false, params: { sha256: org } };
  if (area === "transfers" && name === undefined && UUID.test(org)) return transferRoute(transfers.show, { id: org });
  if (area === "invites" && name === undefined && UUID.test(org)) return { handler: members.show, signedIn: false, params: { id: org } };
  if (area === "moves" && name === undefined && UUID.test(org)) {
    return { handler: withForm(moves.show), signedIn: true, params: { id: org } };
  }
  if (area === "packages" && isPackageCoordinate(org, name)) {
    return { handler: onePackage, signedIn: false, params: { org, name } };
  }
  return null;
}

/** A part of an address as text, or null. */
function decoded(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

async function home({ env, url, user }) {
  if (!user) return welcome(env);
  const offset = offsetOf(url);
  const found = await packagesOfUser(env.DB, user.id, offset);
  return packagesPage(user, found, await logosOf(env.DB, found.items), offset, PACKAGES_PER_PAGE);
}

/** The place in a long list: `?after=50`. */
function offsetOf(url) {
  const after = Number(url.searchParams.get("after"));
  return Number.isInteger(after) && after > 0 && after <= 100000 ? after : 0;
}

function browse(context) {
  return open.browse({ ...context, offset: offsetOf(context.url) });
}

function browseOrgs(context) {
  return open.browseOrgs({ ...context, offset: offsetOf(context.url) });
}

/** Members can change what they see here. Everybody else gets the public page. */
async function onePackage(context) {
  const { env, user, params } = context;
  const found = user && (await packageOfUser(env.DB, user.id, params.org, params.name));
  if (!found) return open.showPackage(context);
  const newest = found.versions[0];
  // Members also see where secrets are.
  const scan = newest && (await scanOf(env.DB, { ...params, version: newest.version }, { all: true }));
  const [logos, role] = await Promise.all([logosOf(env.DB, [params]), memberRole(env.DB, user.id, params.org)]);
  return packagePage(user, found, scan, logos, role === "owner");
}

async function yank({ request, env, user }) {
  const form = await readForm(request);
  const [org, name, version, yanked] = ["org", "name", "version", "yanked"].map((field) => form?.get(field));
  if (!isPackageCoordinate(org, name) || !["yes", "no"].includes(yanked)) return notYours(user);
  const { status, body } = await askRegistry(env, "/yank", { userId: user.id, org, name, version, yanked: yanked === "yes" });
  if (status === 200) return redirect(packageHref(org, name));
  if (status === 403 || status === 404) return notYours(user);
  return problem("Nothing was changed", body.detail ?? "Try again shortly.", packageHref(org, name), user, status);
}

async function orgs({ env, url, user }) {
  const [{ orgs: held }, proofs, operator, addresses] = await Promise.all([
    accountOverview(env.DB, user.id),
    freshProofs(env.DB, user.id),
    isOperator(env.DB, user.id, env.OPERATORS),
    settings.addressesFor(env.DB, user.id),
  ]);
  return orgsPage(user, held, proofs, providersFor(env, "owned"), await logosOf(env.DB, held), addresses, operator, url.searchParams.get("tab"));
}

async function oneOrg(context) {
  const { env, url, user, params } = context;
  const offset = offsetOf(url);
  const found = user && (await orgOfUser(env.DB, user.id, params.org, offset));
  if (!found) return open.showOrg({ ...context, offset });
  const [logos, membership, signing, comments] = await Promise.all([
    logosOf(env.DB, [params, ...found.packages.items]),
    membersOf(env.DB, user.id, params.org),
    orgKeys(env.DB, params.org),
    newestComments(env.DB, user.id, params.org),
  ]);
  // Somebody took them out just now.
  if (!membership) return open.showOrg({ ...context, offset });
  const isOwner = membership.role === "owner";
  return orgPage(user, found, logos, membership, { isOwner, canTransfer: isOwner && transfersOn(env), keys: signing, comments, offset, pageSize: PACKAGES_PER_PAGE });
}

async function claimOrg({ request, env, user }) {
  const form = await readForm(request);
  const org = String(form?.get("org") ?? "").trim().replace(/^@/, "");
  const contact = parseEmail(form?.get("contact"));
  if (!contact || !(await hasEmail(env.DB, user.id, contact))) {
    return problem("The organization was not claimed", "It needs a contact email. Choose one of the addresses of your account.", "/orgs", user, 422);
  }
  const { status, body } = await askRegistry(env, "/claim", { userId: user.id, org });
  if (status === 200 || status === 201) {
    await setFirstContact(env.DB, user.id, body.slug, contact);
    return redirect(`/orgs/${encodeURIComponent(body.slug)}`);
  }
  return notClaimedPage(user, org, body, status);
}

async function askRegistry(env, path, question) {
  const response = await env.REGISTRY.fetch(`https://registry.zpkg.net${path}`, {
    method: "POST",
    body: JSON.stringify(question),
  });
  return { status: response.status, body: await response.json() };
}

/** The same answer for what is missing and for what belongs to someone else. */
function notYours(user) {
  return problem("Not found", "It does not exist, or it belongs to an organization that you are not in.", "/", user, 404);
}

async function tokens({ env, url, user }) {
  const overview = await accountOverview(env.DB, user.id);
  return tokensPage(user, overview.orgs, overview.tokens, { forMcp: url.searchParams.get("for") === "mcp" });
}

async function newToken({ env, user, form, recent }) {
  const asked = form?.getAll("scope") ?? [];
  // Otherwise a stolen cookie could make a token that does what the cookie may not.
  if (chosenScopes(asked)?.some((scope) => POWERFUL_SCOPES.includes(scope)) && !(await recent())) {
    return problem("Sign in again first", "A token that can move packages or change who belongs to an organization needs a sign-in from the last 10 minutes.", "/login", user, 403);
  }
  const result = await createToken(env.DB, user.id, {
    name: form?.get("name") ?? "",
    org: form?.get("org") || null,
    days: Number(form?.get("days")),
    scopes: asked,
  });
  if (result.error) {
    const reason = {
      invalid_name: "Give the token a name of up to 64 characters.",
      invalid_expiry: "Choose how long the token lasts.",
      invalid_scope: "Choose what the token may do.",
      claim_needs_all_orgs: "Only a token for all your organizations can claim a new one.",
      not_a_member: "You do not belong to that organization.",
      too_many_tokens: "You have too many active tokens. Revoke one first.",
    }[result.error];
    return problem("The token was not created", reason, "/tokens", user);
  }
  return newTokenPage(user, result.secret);
}

async function dropToken({ request, env, user }) {
  await revokeToken(env.DB, user.id, (await readForm(request))?.get("id") ?? "");
  return redirect("/tokens");
}

async function readForm(request, maxBytes = MAX_FORM_BYTES) {
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (!(length <= maxBytes)) return null;
  const form = await request.formData().catch(() => null);
  // The forms that send a file read it themselves.
  return form && [...form.values()].every((value) => typeof value === "string") ? form : null;
}
