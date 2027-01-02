/**
 * The second step: a code from the authenticator app of the account that the
 * person chose. An account without an app gets one here, so this is also where
 * a new account is created.
 *
 * Until the code is right, nothing about the account changes. In particular the
 * sign-in is not added to it, so a stranger who controls one of its email
 * addresses does not get a lasting way in.
 *
 * A service that has never opened the account finds it only by an address, which
 * the service may have verified years ago. So the first time also takes a code
 * from the inbox of the account's primary address. It comes after the code from
 * the app, so that strangers cannot make us send mail. An account without an
 * app has nothing else to protect it, so there it comes before the new app.
 */

import { checkEmailCodes, mainEmail, openPurpose, useEmailCodes } from "../../shared/account-emails.js";
import { identityGate } from "../../shared/traffic.js";
import {
  accountLimit,
  accountsFor,
  createAccount,
  createSession,
  describeAccounts,
  endSignup,
  findSignup,
  keepChoice,
  MAX_ACCOUNTS,
  openAccount,
  openLimit,
  SESSION_SECONDS,
  SIGNUP_SECONDS,
} from "../../shared/registry-db.js";
import {
  addAuthenticator,
  authenticatorOf,
  checkCode,
  forApp,
  newRecoveryCodes,
  newSecret,
  prepareReplacement,
  replaceAuthenticator,
  stepOf,
} from "../../shared/second-factor.js";
import { usernameRefusal } from "../../shared/usernames.js";
import { cookie, readCookie, SESSION_COOKIE, SIGNUP_COOKIE } from "./cookies.js";
import { canMail, mailCode } from "./emails.js";
import { escape, page, problem, redirect } from "./pages.js";
import { providerName } from "./providers.js";
import { codePage, inboxPage, recoveryPage, setupPage } from "./second-factor-pages.js";

/** Where a sign-in may lead: `?to=...`. */
export const TARGETS = { orgs: "/orgs", transfers: "/transfers", account: "/account", cli: "/cli" };
export const clearSignup = cookie(SIGNUP_COOKIE, "", 0);
const WRONG = "That code is not right. Enter the one that the app shows now.";

/** What this browser has done of a sign-in so far: `{ person, choice, secret, to }`, or null. */
export async function keptSignup(request, env) {
  const [secret, to = ""] = (readCookie(request, SIGNUP_COOKIE) ?? "").split(".");
  const found = await findSignup(env.DB, secret);
  return found && { ...found, secret, to };
}

export const expired = () =>
  page("Sign-in did not finish", '<p>It expired or was finished already. <a href="/">Start again</a>.</p>', { status: 400, cookies: [clearSignup] });

export const LIMITS = ["service_full", "email_full"];
/** What `accountLimit` found, as HTML. People see only their own addresses here. */
export function limitText({ error, email }, name) {
  if (error === "no_verified_email") return `A new account needs a verified email address, and ${name} did not confirm one.`;
  return error === "email_full"
    ? `${MAX_ACCOUNTS} accounts here use <strong>${escape(email)}</strong> already, and one email address can have no more.`
    : `${MAX_ACCOUNTS} accounts here use this ${name} account already, and one ${name} account can have no more.`;
}

/** Say why this person cannot sign in. */
export function refuse({ error, email }, person, cookies = []) {
  const name = providerName(person.provider);
  const stop = (title, html, status) => page(title, html, { status, cookies: [...cookies, clearSignup] });
  if (error === "known_email") {
    return stop(
      "You already have an account",
      `<p>Somebody uses your email address here, and ${name} does not tell us that it has verified the address.
         If that is you, <a href="/login?to=account">sign in the way you did before</a>. Then you can add ${name}
         under "Account", and use either of them.</p>`,
      409,
    );
  }
  if (error === "no_verified_email") {
    return stop(
      `${name} did not confirm an email address`,
      `<p>A new account needs one that the service has verified, so nothing was created.</p>
       <p>If you can verify your address at ${name}, do that and <a href="/signup">try again</a>. Otherwise
         <a href="/signup">sign up with another service</a>, and add ${name} under "Account" afterwards.</p>
       <p>Do you have an account already? <a href="/login">Sign in the way you did before</a>.</p>`,
      409,
    );
  }
  if (LIMITS.includes(error)) return stop("You have reached a limit", `<p>${limitText({ error, email }, name)} <a href="/login">Sign in</a> to one of them.</p>`, 409);
  if (error === "disabled") return stop("This account is disabled", "<p>Contact the registry operator.</p>", 403);
  return expired();
}

/** On to the code, for the account `id` of `accounts` or for a "new" one with this `username`. */
export async function secondStep(env, { person, secret, to }, accounts, id, username) {
  // One person's accounts often have the same name, and the app shows only a name.
  const at = id === "new" ? accounts.length : accounts.findIndex((account) => account.id === id);
  const limit = await (id === "new" ? accountLimit(env.DB, person) : openLimit(env.DB, person, accounts[at]));
  if (limit) return refuse(limit, person);
  const name = accounts[at]?.login ?? "";
  const label = username ?? accounts[at].username ?? (at > 0 ? `${name.slice(0, 60)} ${at + 1}` : name.slice(0, 60));
  await keepChoice(env.DB, secret, { account: id, username, label, secret: await newSecret(env.TOTP_KEY) });
  return redirect("/verify", [cookie(SIGNUP_COOKIE, `${secret}.${to}`, SIGNUP_SECONDS)]);
}

/** Where this browser is: `{ kept, account, app }`, or `{ answer }` when it has to go elsewhere. `account` is null for a new one. */
async function progress(request, env) {
  const kept = await keptSignup(request, env);
  if (!kept) return { answer: expired() };
  const id = kept.choice?.account;
  if (id === "new") return kept.choice.username ? { kept, account: null, app: null } : { answer: redirect("/signup") };
  const account = id && (await accountsFor(env.DB, kept.person)).accounts.find((one) => one.id === id);
  if (!account) return { answer: redirect("/choose") };
  // Before the code: whoever cannot open this account must not connect an app to it.
  const limit = await openLimit(env.DB, kept.person, account);
  if (limit) return { answer: refuse(limit, kept.person) };
  return { kept, account, app: await authenticatorOf(env.DB, id) };
}

/** Where a sign-in ends. Somebody without a username picks one first. */
function after({ to }, account) {
  const next = TARGETS[to] ?? "/";
  return account && !account.username ? `/account/username${to && `?to=${to}`}` : next;
}

const setup = async (env, { secret, label }, options) => setupPage(await forApp(env.TOTP_KEY, secret, label), options);

/** Whether this sign-in has still to show that it reads the inbox. Not while we cannot send mail. */
const needsInbox = (env, { choice }, account) => Boolean(account && !account.own && !choice.inbox && canMail(env));
/** Whether the code from the app was right. Another app in the meantime asks again. */
const gaveCode = ({ choice }, app) => Boolean(app && choice.code?.app === app.added_at);
/** The app comes first, where there is one. */
const inboxIsNext = (env, kept, account, app) => needsInbox(env, kept, account) && (!app || gaveCode(kept, app));

export async function verify({ request, env }) {
  const { answer, kept, account, app } = await progress(request, env);
  if (answer) return answer;
  if (inboxIsNext(env, kept, account, app)) return redirect("/verify/email");
  return app ? codePage(account, app) : setup(env, kept.choice, { account });
}

export async function verified({ request, env, form }) {
  const { answer, kept, account, app } = await progress(request, env);
  if (answer) return answer;
  const blocked = await identityGate(env.VERIFY_LIMIT, kept.person, account);
  if (blocked) return blocked;
  if (inboxIsNext(env, kept, account, app)) return redirect("/verify/email");
  const code = form?.get("code");
  if (app) {
    const result = await checkCode(env.DB, env.TOTP_KEY, account.id, code);
    if (result.error) return codePage(account, app, result);
    const recovery = Boolean(result.recovery);
    if (!needsInbox(env, kept, account)) return finish(env, kept, account, recovery);
    // A code works once, so this keeps that it was right.
    return mailAndAsk(env, { ...kept, choice: { ...kept.choice, code: { app: app.added_at, recovery } } }, account, app);
  }
  const { secret, label } = kept.choice;
  const step = await stepOf(env.TOTP_KEY, secret, code);
  if (step === null) return setup(env, kept.choice, { account, message: WRONG });
  if (!account && (await usernameRefusal(env.DB, null, kept.choice.username))) return redirect("/signup?taken=yes");
  // Nor create a second account.
  if (!(await endSignup(env.DB, kept.secret))) return expired();
  const { userId, ...failed } = account ? { userId: account.id } : await createAccount(env.DB, kept.person, kept.choice.username);
  if (failed.error) return refuse(failed, kept.person);
  const codes = await addAuthenticator(env.DB, userId, { secret, label, step });
  // Somebody else has just added an app to this account. Theirs counts.
  if (!codes) return expired();
  if (account) {
    const opened = await openAccount(env.DB, kept.person, userId);
    if (opened.error) return refuse(opened, kept.person);
  }
  return recoveryPage(codes, { next: after(kept, account), cookies: await signedIn(env, userId) });
}

/** Open an account that has an app. */
async function finish(env, kept, account, recovery) {
  // A second click must not start a second session.
  if (!(await endSignup(env.DB, kept.secret))) return expired();
  const opened = await openAccount(env.DB, kept.person, account.id);
  if (opened.error) return refuse(opened, kept.person);
  // Whoever used a recovery code may need another app, which is under "Account".
  return redirect(recovery ? "/account#authenticator" : after(kept, account), await signedIn(env, account.id));
}

/**
 * Where the code goes, as `email`, and what the page may say about it: `shown`
 * is null for an address that this person has not shown, until they gave a code
 * from the app. An account from before 0011 may have only hashes. Then it is
 * the address that led here.
 */
async function inboxOf(env, { person }, account, app) {
  const [primary, [{ emails }]] = await Promise.all([mainEmail(env.DB, account.id), describeAccounts(env.DB, [account], person)]);
  const email = primary ?? emails[0];
  return { email, shown: app || emails.includes(email) ? email : null };
}

const askForInbox = (kept, account, shown, options = {}) =>
  inboxPage(account, { service: providerName(kept.person.provider), email: shown, sent: Boolean(kept.choice.mailed), ...options });

/** Keep what was done so far, mail a code, and go to the page that asks for it. */
async function mailAndAsk(env, kept, account, app) {
  const { email, shown } = await inboxOf(env, kept, account, app);
  const service = providerName(kept.person.provider);
  const failed = await mailCode(env, account.id, email, openPurpose(kept.person), `Somebody wants to open your account at ${env.PUBLIC_URL} with a ${service} account that was not used for it before.`);
  await keepChoice(env.DB, kept.secret, { ...kept.choice, mailed: kept.choice.mailed || !failed });
  if (failed) {
    const message = failed === "limit" ? "Enough messages were sent today. Try again tomorrow." : "We could not send the message. Try again later.";
    return askForInbox(kept, account, shown, { message, status: failed === "limit" ? 429 : 502 });
  }
  return redirect("/verify/email", [cookie(SIGNUP_COOKIE, `${kept.secret}.${kept.to}`, SIGNUP_SECONDS)]);
}

/** Where this browser is, if the inbox is next. */
async function inboxProgress(request, env) {
  const found = await progress(request, env);
  if (found.answer || inboxIsNext(env, found.kept, found.account, found.app)) return found;
  return { answer: redirect("/verify") };
}

export async function askInbox({ request, env }) {
  const { answer, kept, account, app } = await inboxProgress(request, env);
  return answer ?? askForInbox(kept, account, (await inboxOf(env, kept, account, app)).shown);
}

/** Only from the button, never for opening a page. */
export async function sendToInbox({ request, env }) {
  const { answer, kept, account, app } = await inboxProgress(request, env);
  return answer ?? mailAndAsk(env, kept, account, app);
}

export async function checkInbox({ request, env, form }) {
  const { answer, kept, account, app } = await inboxProgress(request, env);
  if (answer) return answer;
  const { email, shown } = await inboxOf(env, kept, account, app);
  const checked = await checkEmailCodes(env.DB, account.id, openPurpose(kept.person), [[email, form?.get("code")]]);
  if (!checked || !(await useEmailCodes(env.DB, checked))) {
    return askForInbox(kept, account, shown, {
      message: "That code does not work. It may be mistyped, too old, or replaced by a newer one. After a few wrong tries you need a new one.",
      status: 400,
    });
  }
  if (app) return finish(env, kept, account, kept.choice.code.recovery);
  await keepChoice(env.DB, kept.secret, { ...kept.choice, inbox: true });
  return redirect("/verify", [cookie(SIGNUP_COOKIE, `${kept.secret}.${kept.to}`, SIGNUP_SECONDS)]);
}

const signedIn = async (env, userId) => [clearSignup, cookie(SESSION_COOKIE, await createSession(env.DB, userId), SESSION_SECONDS)];

/**
 * A passkey does not do here. Otherwise it could replace the app, and then
 * change what only the app may change, such as the primary email.
 */
const signInFirst = (user) =>
  problem(
    "Sign in again first",
    "This step needs a sign-in from the last 10 minutes with a service, and with a code from your authenticator app or a recovery code. A passkey is not enough.",
    "/login?to=account",
    user,
    403,
  );

/** Another app in place of the present one, such as for a new phone. */
export async function startReplacement({ env, user, recentCode }) {
  if (!(await recentCode())) return signInFirst(user);
  await prepareReplacement(env.DB, env.TOTP_KEY, user.id);
  return redirect("/account/authenticator");
}

export async function replacement({ env, user, recentCode }) {
  if (!(await recentCode())) return signInFirst(user);
  const app = await authenticatorOf(env.DB, user.id);
  if (!app?.new_secret) return redirect("/account#authenticator");
  return setup(env, { secret: app.new_secret, label: app.label }, { user });
}

export async function replaced({ request, env, form, user, recentCode }) {
  if (!(await recentCode())) return signInFirst(user);
  const app = await authenticatorOf(env.DB, user.id);
  if (!app?.new_secret) return redirect("/account#authenticator");
  const step = await stepOf(env.TOTP_KEY, app.new_secret, form?.get("code"));
  if (step === null) return setup(env, { secret: app.new_secret, label: app.label }, { user, message: WRONG });
  const codes = await replaceAuthenticator(env.DB, user.id, { secret: app.new_secret, step, session: readCookie(request, SESSION_COOKIE) });
  return codes ? recoveryPage(codes, { user, next: "/account" }) : redirect("/account#authenticator");
}

export async function renewRecovery({ env, user, recentCode }) {
  if (!(await recentCode())) return signInFirst(user);
  return recoveryPage(await newRecoveryCodes(env.DB, user.id), { user, next: "/account" });
}
