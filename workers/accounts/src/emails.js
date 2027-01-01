/**
 * The email addresses of an account: adding one with a code that we mail to it,
 * and choosing the main one, which takes a code from the authenticator app.
 * (shared/account-emails.js)
 */

import { addEmail, EMAIL_CODE_SECONDS, hasEmail, newEmailCode, parseEmail, setPrimaryEmail } from "../../shared/account-emails.js";
import { MAX_ACCOUNTS } from "../../shared/registry-db.js";
import { checkCode } from "../../shared/second-factor.js";
import { codeProblem } from "./second-factor-pages.js";
import { escape, hidden, page, problem, redirect } from "./pages.js";

/** Whether we can mail codes. It is the same sender as for domains. */
export const canMail = (env) => Boolean(env.DOMAIN_MAIL_FROM && env.EMAIL);

const stop = (user, reason, status = 400) => problem("The address was not added", reason, "/account#emails", user, status);

const codeForm = (user, email, { message, status = 200 } = {}) =>
  page(
    "Enter the code from the email",
    `${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ""}
     <p>We sent six digits to <strong>${escape(email)}</strong>. They work for ${EMAIL_CODE_SECONDS / 60} minutes. Look in the spam folder too.</p>
     <form method="post" action="/account/emails/code">${hidden({ email })}<label>Code from the email <input class="code" name="code" required autofocus
       inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{3} ?[0-9]{3}" maxlength="7" title="Six digits"></label><button>Add this address</button></form>
     <form method="post" action="/account/emails">${hidden({ email })}<button>Send another code</button></form>
     <p><a href="/account#emails">Cancel</a></p>`,
    { user, status },
  );

/** Mail a code. Soon after a sign-in, because the address gives lasting access to this account. */
export async function sendEmailCode({ env, form, user, recent }) {
  if (!canMail(env)) return stop(user, "We cannot send email yet.", 503);
  const email = parseEmail(form?.get("email"));
  if (!email) return stop(user, "That is not an email address that we can write to.");
  if (await hasEmail(env.DB, user.id, email)) return stop(user, "Your account has this address already.");
  if (!(await recent())) return problem("Sign in again first", "This step needs a sign-in from the last 10 minutes.", "/login?to=account", user, 403);
  const code = await newEmailCode(env.DB, user.id, email);
  if (!code) return stop(user, "Enough messages were sent today. Try again tomorrow.", 429);
  try {
    await env.EMAIL.send({ to: email, from: { email: env.DOMAIN_MAIL_FROM, name: "zpkg" }, subject: "Your code for zpkg", text: message(env, code) });
  } catch (error) {
    console.error("email code failed", error.code ?? error);
    return stop(user, `We could not send a message to ${email}.`, 502);
  }
  return codeForm(user, email);
}

/** It names nobody, because people choose their own names, and those could say anything. */
const message = (env, code) => `Somebody who signed in at ${env.PUBLIC_URL} wants to add this email address to their account.

If that is you, this is the code:

${code}

It works for ${EMAIL_CODE_SECONDS / 60} minutes, and only in the account that asked for it.

If you do not know about this, do nothing and do not pass the code on. Nothing happens without it.
`;

export async function enterEmailCode({ env, form, user }) {
  const email = parseEmail(form?.get("email"));
  if (!email) return redirect("/account#emails");
  const refused = await addEmail(env.DB, user.id, email, form.get("code"));
  if (!refused) return redirect("/account#emails");
  if (refused.error === "wrong_code") {
    return codeForm(user, email, { message: "That code does not work. It may be mistyped, too old, or replaced by a newer one. After a few wrong tries you need a new one.", status: 400 });
  }
  if (refused.error === "disabled") return stop(user, "It belongs to an account that is disabled.", 403);
  return stop(user, `${MAX_ACCOUNTS} accounts here use ${email} already, and one email address can have no more.`, 409);
}

export async function choosePrimary({ env, form, user }) {
  const back = (reason, status = 400) => problem("Your primary email was not changed", reason, "/account#emails", user, status);
  const email = parseEmail(form?.get("email"));
  // Before the code, because each works only once.
  if (!email || !(await hasEmail(env.DB, user.id, email))) return back("Choose one of the addresses of your account.");
  const code = String(form.get("code") ?? "").replace(/\s/g, "");
  // A recovery code is for signing in without the phone. This takes the app itself.
  if (!/^\d{6}$/.test(code)) return back("Enter the six digits that your authenticator app shows now.");
  const result = await checkCode(env.DB, env.TOTP_KEY, user.id, code);
  if (result.error) return back(codeProblem(result), result.error === "wait" ? 429 : 400);
  return (await setPrimaryEmail(env.DB, user.id, email)) ? redirect("/account#emails") : back("Choose one of the addresses of your account.");
}
