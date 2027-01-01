/**
 * Signing in, and the three other reasons to send somebody to a provider.
 *
 * - "sign-in" finds the account and starts a session. Somebody who has none
 *   goes on to the sign-up page, which knows them already.
 * - "sign-up" does the same, and creates the account if there is none.
 * - "show" notes which accounts there belong to the signed-in person, so that
 *   they can claim an org. It gives nobody access to anything.
 * - "connect" adds a way to sign in to the present account.
 *
 * The cookie says which one it was, and holds what only this browser knows.
 */

import {
  connectIdentity,
  createSession,
  endSession,
  endSignup,
  findSignup,
  identitiesOf,
  keepSignup,
  randomSecret,
  saveProofs,
  SESSION_SECONDS,
  sha256Text,
  signIn,
  SIGNUP_SECONDS,
} from "../../shared/registry-db.js";
import { cookie, LOGIN_COOKIE, readCookie, SESSION_COOKIE, SIGNUP_COOKIE } from "./cookies.js";
import { whoCookie } from "./last-sign-in.js";
import { accountPage, continuePage, createAccountPage, page, problem, redirect, signInPage, signUpPage } from "./pages.js";
import { accessToken, authorizeUrl, providerFor, providerName, providersFor } from "./providers.js";

const LOGIN_SECONDS = 600;
/** Where it may lead: `?to=...`. */
const TARGETS = { orgs: "/orgs", transfers: "/transfers", account: "/account" };
const WHAT = { "sign-in": "person", "sign-up": "person", connect: "person", show: "owned" };
/** Only somebody who is signed in comes back from these. */
const FOR_USERS = ["connect", "show"];
const clearLogin = cookie(LOGIN_COOKIE, "", 0);
const clearSignup = cookie(SIGNUP_COOKIE, "", 0);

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
  if (user) return redirect("/");
  const [secret] = keptSignup(request);
  const person = url.searchParams.has("other") ? null : await findSignup(env.DB, secret);
  if (person) return createAccountPage(person, providerName(person.provider));
  return signUpPage(providersFor(env, "person"), to);
}

/** The person agreed to an account. */
export async function createAccount({ request, env }) {
  const [secret, to] = keptSignup(request);
  const person = await findSignup(env.DB, secret);
  if (!person) return page("Sign-up did not finish", '<p>It expired or was finished already. <a href="/">Start again</a>.</p>', { status: 400, cookies: [clearSignup] });
  const finished = await finishSignIn(env, { name: providerName(person.provider) }, person, to, true);
  await endSignup(env.DB, secret);
  return finished;
}

const keptSignup = (request) => (readCookie(request, SIGNUP_COOKIE) ?? "").split(".");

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

export async function account({ env, user }) {
  return accountPage(user, await identitiesOf(env.DB, user.id), providersFor(env, "person"));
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
      : await finishSignIn(env, provider, person, to, mode === "sign-up");
  } finally {
    // We never use this access again, so nobody else should be able to. It is no error if this fails.
    await provider.giveBack?.(env, token, mode === "show");
  }
}

const stop = (title, html, status) => page(title, html, { status, cookies: [clearLogin, clearSignup] });
const unconfirmed = ({ name }) => stop(`${name} did not confirm the sign-in`, '<p>Nothing was changed. <a href="/">Start again</a>.</p>', 502);

/** For the browser to remember. A kept sign-up has no address any more, and the browser got it before that. */
const remembered = (person) => (person.email === undefined ? [] : [whoCookie(person)]);

async function finishSignIn(env, { name }, person, to, create) {
  const { userId, error } = await signIn(env.DB, person, { create });
  if (error === "no_account") {
    const secret = await keepSignup(env.DB, person);
    return redirect("/signup", [clearLogin, cookie(SIGNUP_COOKIE, `${secret}.${to}`, SIGNUP_SECONDS), ...remembered(person)]);
  }
  if (error === "known_email") {
    return stop(
      "You already have an account",
      `<p>Somebody uses your email address here, and ${name} does not tell us that it has verified the address.
         If that is you, <a href="/login?to=account">sign in the way you did before</a>. Then you can add ${name}
         under "Account", and use either of them.</p>`,
      409,
    );
  }
  if (error) return stop("This account is disabled", "<p>Contact the registry operator.</p>", 403);
  const session = await createSession(env.DB, userId);
  return redirect(TARGETS[to] ?? "/", [clearLogin, clearSignup, cookie(SESSION_COOKIE, session, SESSION_SECONDS), ...remembered(person)]);
}

async function finishShow(env, user, provider, key, token, to) {
  const owned = await provider.owned(token);
  if (!owned) {
    return stop(`${provider.name} did not show your accounts`, '<p>Nothing was changed. <a href="/orgs">Try again</a>, and allow zpkg to read them.</p>', 502);
  }
  await saveProofs(env.DB, user.id, key, owned);
  return redirect(TARGETS[to] ?? "/orgs", [clearLogin]);
}

async function finishConnect(env, user, { name }, person) {
  if (await connectIdentity(env.DB, user.id, person)) return redirect("/account", [clearLogin]);
  return stop(
    "This belongs to another account",
    `<p>Somebody already uses this ${name} account here, with organizations or tokens of their own. Nothing was changed.
       <a href="/account">Go back</a></p>`,
    409,
  );
}

function hexToBase64Url(hex) {
  const bytes = hex.match(/../g).map((pair) => Number.parseInt(pair, 16));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
