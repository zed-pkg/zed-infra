/**
 * Signing in, and the three other reasons to send somebody to a provider.
 *
 * - "sign-in" leads to /choose, where the person confirms which account they
 *   mean. Somebody who has none goes on to the sign-up page, which knows them
 *   already.
 * - "sign-up" is for an account that does not exist yet. Somebody who has one
 *   already chooses between that and another one.
 * - "show" notes which accounts there belong to the signed-in person, so that
 *   they can claim an org. It gives nobody access to anything.
 * - "connect" adds a way to sign in to the present account.
 *
 * The cookie says which one it was, and holds what only this browser knows.
 *
 * Every new account gets a username at /signup.
 * The first two end at /verify (second-factor.js). Only a code from the
 * person's authenticator app creates an account or starts a session. The other
 * way in is a passkey (passkeys.js).
 */

import { identityGate } from "../../shared/traffic.js";
import {
  accountFor,
  accountLimit,
  connectProblem,
  describeAccounts,
  endSession,
  findPerson,
  identitiesOf,
  keepSignup,
  openAccount,
  openLimit,
  randomSecret,
  saveProofs,
  setAvatar,
  sha256Text,
  SIGNUP_SECONDS,
  verifiedEmails,
} from "../../shared/registry-db.js";
import { passkeysOf } from "../../shared/passkeys.js";
import { authenticatorOf } from "../../shared/second-factor.js";
import { cleanUsername, nextChange, setUsername, suggestUsername, usernameRefusal } from "../../shared/usernames.js";
import { primaryEmail } from "../../shared/account-emails.js";
import { AVATARS } from "./avatar.js";
import { cookie, LOGIN_COOKIE, readCookie, SESSION_COOKIE, SIGNUP_COOKIE } from "./cookies.js";
import { askForService, canMail, notJoined } from "./emails.js";
import { whoCookie } from "./last-sign-in.js";
import { accountPage, choosePage, continuePage, createAccountPage, page, problem, redirect, signInPage, signUpPage, usernamePage } from "./pages.js";
import { accessToken, authorizeUrl, providerFor, providerName, providersFor } from "./providers.js";
import { clearSignup, expired, keptSignup, limitText, refuse, secondStep, TARGETS } from "./second-factor.js";

const LOGIN_SECONDS = 600;
const WHAT = { "sign-in": "person", "sign-up": "person", connect: "person", show: "owned" };
/** Only somebody who is signed in comes back from these. */
const FOR_USERS = ["connect", "show"];
const clearLogin = cookie(LOGIN_COOKIE, "", 0);

const targetOf = (url) => {
  const to = url.searchParams.get("to") ?? "";
  return Object.hasOwn(TARGETS, to) ? to : "";
};

async function begin(env, mode, key, to) {
  const [state, verifier] = [randomSecret(), randomSecret()];
  const challenge = hexToBase64Url(await sha256Text(verifier));
  return {
    href: authorizeUrl(env, providerFor(env, key, WHAT[mode]), { state, challenge, showing: mode === "show" }),
    cookies: [cookie(LOGIN_COOKIE, [state, verifier, mode, key, to].join("."), LOGIN_SECONDS)],
  };
}

export const welcome = (env, to = "") => signInPage(providersFor(env, "person"), to);

export async function login({ env, url }) {
  const [key, to] = [url.searchParams.get("with"), targetOf(url)];
  if (!providerFor(env, key, "person")) return welcome(env, to);
  const { href, cookies } = await begin(env, "sign-in", key, to);
  return redirect(href, cookies);
}

/**
 * The page to sign up on. After a sign-in without an account it asks only
 * whether to create one, unless the person wants another service (`?other`).
 */
export async function signup({ request, env, url, user }) {
  const [key, to] = [url.searchParams.get("with"), targetOf(url)];
  if (providerFor(env, key, "person")) {
    const { href, cookies } = await begin(env, "sign-up", key, to);
    return redirect(href, cookies);
  }
  const other = url.searchParams.has("other");
  const kept = other ? null : await keptSignup(request, env);
  if (kept) return newAccount(env, kept, { error: url.searchParams.has("taken") ? "username_taken" : undefined });
  if (user && !other) return redirect("/");
  return signUpPage(providersFor(env, "person"), to);
}

/** The page that creates an account, for somebody whom a service has just named. */
async function newAccount(env, { person }, { typed, error } = {}) {
  const found = await findPerson(env.DB, person);
  const limit = found.error ? found : await accountLimit(env.DB, person);
  if (limit) return refuse(limit, person);
  const username = typed ?? (await suggestUsername(env.DB, null, person.login));
  return createAccountPage(person, providerName(person.provider), { username, error, another: found.accounts.length > 0 });
}

/** The person agreed to an account and picked its username. It is created once they have an authenticator app. */
export async function createAccount({ request, env, form }) {
  const kept = await keptSignup(request, env);
  if (!kept) return expired();
  const blocked = await identityGate(env.SIGNUP_LIMIT, kept.person);
  if (blocked) return blocked;
  const { accounts, error } = await findPerson(env.DB, kept.person);
  if (error) return refuse({ error }, kept.person);
  // They got an account in the meantime.
  if (accounts.length > 0 && form?.get("another") !== "yes") return redirect("/choose");
  const username = cleanUsername(form?.get("username"));
  const refused = await usernameRefusal(env.DB, null, username);
  if (refused) return newAccount(env, kept, { typed: username, error: refused });
  return secondStep(env, kept, accounts, "new", username);
}

/** Which account to sign in to. Everybody confirms it, also with only one. */
export async function choose({ request, env }) {
  const kept = await keptSignup(request, env);
  if (!kept) return expired();
  const { accounts, error } = await findPerson(env.DB, kept.person);
  if (error) return refuse({ error }, kept.person);
  if (accounts.length === 0) return redirect("/signup");
  const described = await describeAccounts(env.DB, accounts, kept.person);
  const service = providerName(kept.person.provider);
  const limit = await accountLimit(env.DB, kept.person);
  return choosePage(kept.person, verifiedEmails(kept.person), service, described, limit && limitText(limit, service));
}

export async function chosen({ request, env, form }) {
  const kept = await keptSignup(request, env);
  if (!kept) return expired();
  const { accounts, error } = await findPerson(env.DB, kept.person);
  if (error) return refuse({ error }, kept.person);
  const id = form?.get("account") ?? "";
  if (id === "new") {
    const limit = await accountLimit(env.DB, kept.person);
    return limit ? refuse(limit, kept.person) : redirect("/signup");
  }
  if (!accounts.some((account) => account.id === id)) return redirect("/choose");
  return secondStep(env, kept, accounts, id);
}

export async function show({ env, url, user }) {
  const key = url.searchParams.get("with");
  if (!providerFor(env, key, "owned")) return problem("Not available", "This service is not set up here.", "/orgs", user, 404);
  const { href, cookies } = await begin(env, "show", key, targetOf(url) || "orgs");
  return redirect(href, cookies);
}

/**
 * Only from our own form and soon after a sign-in, because it gives lasting
 * access. A browser does not follow a form to another site here, hence the
 * page in between.
 */
export async function connect({ env, form, user, recent }) {
  const key = form?.get("with");
  const provider = providerFor(env, key, "person");
  if (!provider) return problem("Not available", "This service is not set up here.", "/account", user, 404);
  if (!(await recent())) {
    return problem("Sign in again first", "This step needs a sign-in from the last 10 minutes.", "/login?to=account", user, 403);
  }
  const { href, cookies } = await begin(env, "connect", key, "account");
  return continuePage(user, provider.name, href, cookies);
}

export async function account({ env, url, user }) {
  const from = Number(url.searchParams.get("pictures") ?? 0);
  const first = Number.isInteger(from) && from >= 0 && from < AVATARS ? from : 0;
  const [identities, authenticator, primary, passkeys] = await Promise.all([
    identitiesOf(env.DB, user.id),
    authenticatorOf(env.DB, user.id),
    primaryEmail(env.DB, user.id),
    passkeysOf(env.DB, user.id),
  ]);
  return accountPage(user, identities, providersFor(env, "person"), { firstAvatar: first, authenticator, primary, canMail: canMail(env), passkeys });
}

export async function pickAvatar({ env, form, user }) {
  const picked = form?.get("avatar") ?? "";
  if (!/^\d{1,3}$/.test(picked) || Number(picked) >= AVATARS) return problem("Nothing was changed", "There is no such picture.", "/account", user);
  await setAvatar(env.DB, user.id, Number(picked));
  return redirect("/account");
}

/** Pick or change the username. `to` is where a sign-in was leading. */
export async function username({ env, url, user }) {
  const suggested = user.username ?? (await suggestUsername(env.DB, user.id, user.login));
  return usernamePage(user, { username: suggested, to: targetOf(url), until: nextChange(user) });
}

export async function pickUsername({ env, form, user }) {
  const [typed, to] = [cleanUsername(form?.get("username")), form?.get("to") ?? ""];
  const error = await setUsername(env.DB, user.id, typed);
  if (error) return usernamePage(user, { username: typed, to, until: nextChange(user), error });
  return redirect(Object.hasOwn(TARGETS, to) ? TARGETS[to] : user.username ? "/account" : "/");
}

export async function logout({ request, env }) {
  const session = readCookie(request, SESSION_COOKIE);
  if (session) await endSession(env.DB, session);
  return redirect("/", [cookie(SESSION_COOKIE, "", 0)]);
}

export async function callback({ request, env, url, user }) {
  const [state, verifier, mode, key, to] = (readCookie(request, LOGIN_COOKIE) ?? "").split(".");
  const code = url.searchParams.get("code");
  const provider = Object.hasOwn(WHAT, mode ?? "") ? providerFor(env, key, WHAT[mode]) : null;
  if (!state || !verifier || !provider || !code || url.searchParams.get("state") !== state || (FOR_USERS.includes(mode) && !user)) {
    return page("Sign-in did not finish", '<p>It expired or was cancelled. <a href="/">Start again</a>.</p>', { status: 400, cookies: [clearLogin] });
  }
  const token = await accessToken(env, provider, code, verifier);
  if (!token) return unconfirmed(provider);
  try {
    if (mode === "show") return await finishShow(env, user, provider, key, token, to);
    const person = await provider.person(token);
    if (!person) return unconfirmed(provider);
    return mode === "connect"
      ? await finishConnect(env, user, provider, person)
      : await finishSignIn(env, person, to);
  } finally {
    // We never use this access again, so nobody else should be able to. It is no error if this fails.
    await provider.giveBack?.(env, token, mode === "show");
  }
}

const stop = (title, html, status) => page(title, html, { status, cookies: [clearLogin, clearSignup] });
const unconfirmed = ({ name }) => stop(`${name} did not confirm the sign-in`, '<p>Nothing was changed. <a href="/">Start again</a>.</p>', 502);

async function finishSignIn(env, person, to) {
  const { accounts, error } = await findPerson(env.DB, person);
  if (error) return refuse({ error }, person, [clearLogin]);
  const secret = await keepSignup(env.DB, person);
  return redirect(accounts.length > 0 ? "/choose" : "/signup", [clearLogin, whoCookie(person), cookie(SIGNUP_COOKIE, `${secret}.${to}`, SIGNUP_SECONDS)]);
}

async function finishShow(env, user, provider, key, token, to) {
  const owned = await provider.owned(token);
  if (!owned) {
    return stop(`${provider.name} did not show your accounts`, '<p>Nothing was changed. <a href="/orgs">Try again</a>, and allow zpkg to read them.</p>', 502);
  }
  await saveProofs(env.DB, user.id, key, owned);
  return redirect(TARGETS[to] ?? "/orgs", [clearLogin]);
}

/**
 * Only a service that has opened this account before needs nothing more. One
 * that just has an address of it has to be confirmed like any other, because
 * the service may have verified that address years ago.
 */
async function finishConnect(env, user, { name }, person) {
  const done = (answer) => {
    answer.headers.append("set-cookie", clearLogin);
    return answer;
  };
  const blocked = await connectProblem(env.DB, user.id, person);
  if (blocked?.error === "disabled") return done(notJoined(user, blocked, name));
  const account = await accountFor(env.DB, person, user.id);
  if (account?.own) {
    const opened = await openAccount(env.DB, person, user.id);
    return done(opened.error ? notJoined(user, opened, name) : redirect("/account"));
  }
  const refused = account ? await openLimit(env.DB, person, account) : blocked;
  return done(refused ? notJoined(user, refused, name) : await askForService(env, user, person));
}

function hexToBase64Url(hex) {
  const bytes = hex.match(/../g).map((pair) => Number.parseInt(pair, 16));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
