/**
 * Signing in with a passkey, and the passkeys of an account (shared/passkeys.js).
 *
 * A passkey replaces the service and the code from the authenticator app. So
 * adding one takes such a code, and a stolen session cannot do it.
 */

import { addPasskey, MAX_PASSKEYS, newChallenge, passkeysOf, removePasskey, usePasskey } from "../../shared/passkeys.js";
import { createSession, SESSION_SECONDS, WITH_PASSKEY } from "../../shared/registry-db.js";
import { ALGORITHMS, toBase64Url } from "../../shared/webauthn.js";
import { APP_CODE_FIELD, appCodeProblem } from "./app-code.js";
import { cookie, SESSION_COOKIE } from "./cookies.js";
import { day, escape, hidden, page, problem, redirect, table } from "./pages.js";
import { PASSKEY_SCRIPT } from "./passkey-script.js";
import { TARGETS } from "./second-factor.js";

export const siteOf = (env) => ({ origin: env.PUBLIC_URL, host: new URL(env.PUBLIC_URL).hostname });

/** The answer that the script put into the form, or null. */
export function answerIn(form) {
  try {
    const answer = JSON.parse(form.get("answer"));
    return typeof answer === "object" ? answer : null;
  } catch {
    return null;
  }
}

/** A form whose button asks the browser for a passkey. `fields` are hidden ones. */
export const passkeyForm = (action, label, options, fields = {}) =>
  `<form id="passkey" method="post" action="${action}" data-options="${escape(JSON.stringify(options))}">${hidden({ ...fields, answer: "" })}
     <button type="button" disabled>${escape(label)}</button></form><p id="passkey-problem" class="notice" role="alert" hidden></p>
   <noscript><p class="notice">Passkeys need JavaScript.</p></noscript>`;

/** What the browser needs to ask for a signature. Without `ids` it offers every passkey that it has for this site. */
export const askFor = (env, challenge, ids) => ({
  challenge,
  rpId: siteOf(env).host,
  userVerification: "required",
  timeout: 300000,
  ...(ids && { allowCredentials: ids }),
});

const targetOf = (to) => (Object.hasOwn(TARGETS, to ?? "") ? to : "");

const signInPage = async (env, to, { message, status = 200 } = {}) =>
  page(
    "Sign in with a passkey",
    `${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ""}
     <p>Your device asks for your fingerprint, your face or its PIN. Then you are signed in, without a code.</p>
     ${passkeyForm("/passkey", "Use my passkey", askFor(env, await newChallenge(env.DB, "sign-in")), { to })}
     <p>No passkey yet? <a href="/login">Sign in with a service</a>, and add one under "Account".</p>`,
    { open: true, status, script: PASSKEY_SCRIPT },
  );

/** Each view makes a challenge, so one address cannot open this without end. */
const tooOften = async ({ request, env }) =>
  env.READ_LIMIT && !(await env.READ_LIMIT.limit({ key: `passkey:${request.headers.get("cf-connecting-ip") ?? ""}` })).success
    ? problem("Too many requests", "Try again in a minute.", "/login", null, 429)
    : null;

export const passkeyLogin = async (context) =>
  (await tooOften(context)) ?? signInPage(context.env, targetOf(context.url.searchParams.get("to")));

export async function passkeySignIn(context) {
  const { env, form } = context;
  const refused = await tooOften(context);
  if (refused) return refused;
  const to = targetOf(form?.get("to"));
  const userId = await usePasskey(env.DB, "sign-in", null, form && answerIn(form), siteOf(env));
  if (!userId) return signInPage(env, to, { message: "That passkey does not open an account here. It may have been removed, or the page was open too long.", status: 400 });
  return redirect(TARGETS[to] ?? "/", [cookie(SESSION_COOKIE, await createSession(env.DB, userId, WITH_PASSKEY), SESSION_SECONDS)]);
}

const notAdded = (user, reason, status = 400) => problem("The passkey was not added", reason, "/account#passkeys", user, status);
const nameIn = (form) => {
  const name = String(form?.get("name") ?? "").trim();
  return /^[^\p{C}]{1,64}$/u.test(name) ? name : null;
};

/** After the code from the app, the page whose button makes the passkey. */
export async function startPasskey({ env, form, user }) {
  const name = nameIn(form);
  if (!name) return notAdded(user, "Give it a name of up to 64 characters, such as the device it is on.");
  const present = await passkeysOf(env.DB, user.id);
  if (present.length >= MAX_PASSKEYS) return notAdded(user, `You have ${MAX_PASSKEYS} passkeys already. Remove one first.`);
  const refused = await appCodeProblem(env, user, form.get("code"));
  if (refused) return notAdded(user, refused.reason, refused.status);
  const options = {
    add: true,
    challenge: await newChallenge(env.DB, "add", user.id),
    rp: { id: siteOf(env).host, name: "zpkg" },
    user: { id: toBase64Url(new TextEncoder().encode(user.id)), name: user.login, displayName: user.login },
    pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
    excludeCredentials: present.map(({ id }) => id),
    attestation: "none",
    timeout: 300000,
  };
  return page(
    "Add a passkey",
    `<p>Your device or password manager now makes the passkey <strong>${escape(name)}</strong>. Whoever can unlock it can sign in here as you.</p>
     ${passkeyForm("/account/passkeys/save", "Make the passkey", options, { name })}
     <p><a href="/account#passkeys">Cancel</a></p>`,
    { user, script: PASSKEY_SCRIPT },
  );
}

export async function savePasskey({ env, form, user }) {
  const name = nameIn(form);
  const error = name ? await addPasskey(env.DB, user.id, name, answerIn(form), siteOf(env)) : "not_confirmed";
  if (error === "too_many") return notAdded(user, `It is here already, or you have ${MAX_PASSKEYS} of them.`);
  return error ? notAdded(user, "Your device did not confirm it, or the page was open too long. Start again.") : redirect("/account#passkeys");
}

/** Soon after a sign-in, so that a stolen session cannot take the owner's away. */
export async function dropPasskey({ env, form, user, recent }) {
  if (!(await recent())) return problem("Sign in again first", "This step needs a sign-in from the last 10 minutes.", "/login?to=account", user, 403);
  await removePasskey(env.DB, user.id, form?.get("id") ?? "");
  return redirect("/account#passkeys");
}

/** Its part of the account page. */
export function passkeysPart(passkeys) {
  const rows = passkeys.map(
    ({ id, name, added_at: added, last_used_at: used }) => `<tr><td>${escape(name)}</td><td>${day(added)}</td><td>${used === null ? "never" : day(used)}</td>
      <td><form method="post" action="/account/passkeys/remove">${hidden({ id })}<button>Remove</button></form></td></tr>`,
  );
  return `<h2 id="passkeys">Your passkeys</h2>
     <p>With a passkey you sign in by fingerprint, face or PIN. It takes no other service and no code.</p>
     ${rows.length ? table(["Name", "Added", "Last used", ""], rows) : ""}
     <form method="post" action="/account/passkeys"><label>Name of a new one <input name="name" required maxlength="64" placeholder="My laptop"></label>
       ${APP_CODE_FIELD}<button>Add a passkey</button></form>`;
}
