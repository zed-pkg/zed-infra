/**
 * Changes to how an account is reached: another address, another primary one,
 * or a service that has never opened the account.
 * (shared/account-emails.js)
 *
 * Each takes a code from the inbox of the primary address, and the
 * authenticator app or a passkey. An address that no service has verified takes
 * a code from its own inbox too, and so does a new primary one. While we cannot
 * send mail, the app or the passkey is all that we can ask for.
 *
 * Somebody who has lost the inbox of the primary address waits a week instead
 * (shared/lost-inbox.js). The same form starts the wait and ends it.
 */

import {
  checkEmailCodes, EMAIL_CODE_SECONDS, emailPerson, hasEmail, isHeld, mainEmail, newEmailCode, parseEmail, setPrimaryEmail, useEmailCodes,
} from "../../shared/account-emails.js";
import { canStop, LOST_INBOX_DAYS, lostInbox, newStopSecret, readyAt, stopWait, waitForInbox } from "../../shared/lost-inbox.js";
import { newChallenge, passkeysOf, usePasskey } from "../../shared/passkeys.js";
import { accountFor, connectIdentity, connectProblem, endSignup, findSignup, keepChoice, keepSignup, openAccount, releaseEmail } from "../../shared/registry-db.js";
import { APP_CODE_FIELD, appCodeProblem } from "./app-code.js";
import { answerIn, askFor, passkeyForm, siteOf } from "./passkeys.js";
import { day, escape, hidden, page, problem, redirect } from "./pages.js";
import { PASSKEY_SCRIPT } from "./passkey-script.js";
import { providerName } from "./providers.js";
import { limitText } from "./second-factor.js";

/** Whether we can mail codes. It is the same sender as for domains. */
export const canMail = (env) => Boolean(env.DOMAIN_MAIL_FROM && env.EMAIL);

const stop = (user, reason, status = 400) => problem("Nothing was changed", reason, "/account#emails", user, status);

/** Why a sign-in cannot join this account, as a page. */
export const notJoined = (user, refused, name) =>
  refused.error === "disabled"
    ? stop(user, "It belongs to an account that is disabled.", 403)
    : page("You have reached a limit", `<p>${limitText(refused, name)} Nothing was changed. <a href="/account">Go back</a></p>`, { user, status: 409 });

/** How an address joins the account: `{ held, refused, add }`. `refused` is a page or null, and so is what `add` returns. */
async function joining(db, user, email) {
  const held = await isHeld(db, user.id, email);
  const person = await emailPerson(email);
  // The address is the service here, so both limits are the same one.
  const notAdded = ({ error }) => notJoined(user, error === "service_full" ? { error: "email_full", email } : { error, email }, "email");
  const limit = await connectProblem(db, user.id, person);
  return {
    held,
    refused: limit && notAdded(limit),
    add: async () => {
      if (held) return (await releaseEmail(db, user.id, email)) ? null : stop(user, "This address cannot be added now. Try again.", 409);
      const full = await connectIdentity(db, user.id, person);
      return full && notAdded(full);
    },
  };
}

/** The change for somebody who cannot read the inbox of `current`: it starts the wait, or ends it when the week is over. */
async function lostChange({ env, user }, { current, email, has }) {
  const db = env.DB;
  if (!canMail(env) || !current) return { answer: stop(user, "You can change your primary email without waiting.") };
  if (email === current) return { answer: stop(user, "It is your primary email already.") };
  const found = await lostInbox(db, user.id);
  const waits = found?.old_email === current ? found : null;
  if (waits && waits.new_email !== email) return { answer: stop(user, "Another address is waiting to become your primary one. Stop that first.", 409) };
  if (waits && !waits.ready) return { answer: stop(user, `You can do this from ${day(waits.ready_at)} on.`, 409) };
  const join = has ? null : await joining(db, user, email);
  if (join?.refused) return { answer: join.refused };
  const both = `<strong>${escape(current)}</strong> to <strong>${escape(email)}</strong>`;
  // Not the same purpose, so that a code for the start does not end the wait.
  const change = { fields: { kind: "lost", email }, inboxes: [email], what: `make ${email} its primary address` };
  if (waits) {
    return {
      ...change,
      purpose: `found:${current}:${email}`,
      title: "Change your primary email",
      text: `<p>The wait is over. Your primary email changes from ${both}.</p>`,
      apply: async () => (await join?.add()) ?? ((await setPrimaryEmail(db, user.id, email)) ? null : stop(user, "This address cannot become your primary one now. Try again.", 409)),
    };
  }
  return {
    ...change,
    purpose: `lost:${current}:${email}`,
    title: "You cannot read your primary inbox",
    text: `<p>Your primary email can change from ${both} in ${LOST_INBOX_DAYS} days. We write to the old address now, and whoever reads it can stop this.
         From ${day(readyAt())} on, come back to this account and finish it.</p>`,
    apply: async () => {
      const secret = newStopSecret();
      const failed = await send(env, current, "Your primary email at zpkg is about to change", warning(env, secret));
      // An address that refuses our mail is what a lost inbox looks like. Every page of the account shows the wait too.
      if (failed && failed !== "E_RECIPIENT_SUPPRESSED") return stop(user, `We could not warn ${current}, so the wait did not start. Try again later.`, 502);
      return (await waitForInbox(db, user.id, { oldEmail: current, newEmail: email, secret })) ? null : stop(user, "Connect an authenticator app first.", 409);
    },
  };
}

/** It does not say which address is the new one: the old inbox may belong to somebody else by now, such as a former employer. */
const warning = (env, secret) => `Somebody who signed in to your account at ${env.PUBLIC_URL} says that they can no longer read this inbox. They want another address to become the primary one of the account.

They can do that from ${day(readyAt())} on.

If that is you, do nothing now.

If not, stop it here:

${env.PUBLIC_URL}/account/emails/stop?key=${secret}

Then sign in and connect another authenticator app under "Account", because whoever did this could use yours or one of your passkeys.
`;

/**
 * What the form asks for, or `{ answer }` when that cannot be. `purpose` names
 * the change, `inboxes` are the addresses that get a code, `what` completes
 * "wants to ...", and `apply` makes the change and returns a page when it is refused.
 */
async function changeIn({ env, user, form }) {
  const db = env.DB;
  const kind = form?.get("kind") ?? "add";
  const current = await mainEmail(db, user.id);
  const plan = (rest, more = []) => ({ ...rest, inboxes: canMail(env) ? [...new Set([current, ...more])].filter(Boolean) : [] });
  if (kind === "service") {
    const secret = form.get("secret") ?? "";
    const kept = await findSignup(db, secret);
    // Another person's sign-in, or one that was to be something else, does not do.
    if (kept?.choice?.connect !== user.id) return { answer: stop(user, "It took too long. Start again.") };
    const { person } = kept;
    const name = providerName(person.provider);
    return plan({
      purpose: `service:${person.provider}:${person.subject}`,
      what: `add a ${name} account`,
      title: `Add ${name}`,
      text: `<p>Whoever can use the ${escape(name)} account <strong>${escape(person.login)}</strong> can then open this account, after the code from your authenticator app.</p>`,
      fields: { kind, secret },
      apply: async () => {
        if (!(await endSignup(db, secret))) return stop(user, "It was added already, or it took too long.");
        // By an address that the account has, it joins as at a sign-in: its other addresses wait.
        const refused = (await accountFor(db, person, user.id)) ? await openAccount(db, person, user.id) : await connectIdentity(db, user.id, person);
        return refused?.error ? notJoined(user, refused, name) : null;
      },
    });
  }
  const email = parseEmail(form?.get("email"));
  if (!email) return { answer: stop(user, "That is not an email address that we can write to.") };
  const has = await hasEmail(db, user.id, email);
  if (kind === "lost") return lostChange({ env, user }, { current, email, has });
  if (kind === "primary") {
    if (!has) return { answer: stop(user, "Choose one of the addresses of your account.") };
    if (email === current) return { answer: stop(user, "It is your primary email already.") };
    return plan(
      {
        purpose: `primary:${current}:${email}`,
        what: `make ${email} its primary address`,
        title: "Change your primary email",
        text: `<p>It changes from <strong>${escape(current)}</strong> to <strong>${escape(email)}</strong>. From then on, changes take a code from the new one.</p>`,
        fields: { kind, email },
        apply: async () => ((await setPrimaryEmail(db, user.id, email)) ? null : stop(user, "Choose one of the addresses of your account.")),
      },
      [email],
    );
  }
  if (has) return { answer: stop(user, "Your account has this address already.") };
  const { held, refused, add } = await joining(db, user, email);
  if (!held && !canMail(env)) return { answer: stop(user, "We cannot send email yet.", 503) };
  if (refused) return { answer: refused };
  return plan(
    {
      purpose: `add:${email}`,
      what: `add the address ${email}`,
      title: "Add an email address",
      text: `<p>Whoever controls <strong>${escape(email)}</strong> can then choose this account, and needs the code from your authenticator app to open it.</p>`,
      fields: { kind: "add", email },
      apply: add,
    },
    held ? [] : [email],
  );
}

/** The field for the code from the inbox at this place in `inboxes`. */
const fieldOf = (index) => `mailed_${index}`;
const codesIn = (form, inboxes) => inboxes.map((email, index) => [email, form?.get(fieldOf(index))]);

async function askPage(env, user, change, { message, status = 200 } = {}) {
  const passkeys = await passkeysOf(env.DB, user.id);
  const mailed = change.inboxes.map(
    (email, index) => `<label>Code from the inbox of ${escape(email)} <input class="code" name="${fieldOf(index)}" required inputmode="numeric"
       autocomplete="off" pattern="[0-9]{3} ?[0-9]{3}" maxlength="7" title="Six digits"></label>`,
  );
  return page(
    change.title,
    `${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ""}${change.text}
     ${mailed.length ? `<p>We sent six digits to <strong>${change.inboxes.map(escape).join("</strong> and <strong>")}</strong>${mailed.length > 1 ? ", different ones to each" : ""}. They work for ${EMAIL_CODE_SECONDS / 60} minutes. Look in the spam folder too.</p>` : ""}
     <form method="post" action="/account/emails/confirm">${hidden(change.fields)}${mailed.join("")}${APP_CODE_FIELD}<button>Confirm</button>
       ${passkeys.length ? '<button name="with" value="passkey" formnovalidate>Use a passkey instead of the app</button>' : ""}</form>
     ${mailed.length ? `<form method="post" action="/account/emails">${hidden(change.fields)}<button>Send new codes</button></form>` : ""}
     <p><a href="/account#emails">Cancel</a></p>`,
    { user, status },
  );
}

const WRONG_MAIL = "A code from your email does not work. It may be mistyped, too old, or replaced by a newer one. After a few wrong tries you need new ones.";

/** Mail the codes for a change, and ask for them. Only soon after a sign-in, because each message may bother somebody. */
export async function startChange(context) {
  const { env, user, recent } = context;
  const change = await changeIn(context);
  if (change.answer) return change.answer;
  if (!(await recent())) return problem("Sign in again first", "This step needs a sign-in from the last 10 minutes.", "/login?to=account", user, 403);
  return mailAndAsk(env, user, change);
}

async function mailAndAsk(env, user, change) {
  for (const email of change.inboxes) {
    const failed = await mailCode(env, user.id, email, change.purpose, `Somebody who signed in at ${env.PUBLIC_URL} wants to ${change.what}.`);
    if (failed === "limit") return stop(user, "Enough messages were sent today. Try again tomorrow.", 429);
    if (failed) return stop(user, `We could not send a message to ${email}.`, 502);
  }
  return askPage(env, user, change);
}

/** Mail a new code for this purpose. Returns null, or why not: "limit" or "failed". `why` is the first line of the message. */
export async function mailCode(env, userId, email, purpose, why) {
  const code = await newEmailCode(env.DB, userId, email, purpose);
  if (!code) return "limit";
  return (await send(env, email, "Your code for zpkg", message(why, code))) && "failed";
}

/** Returns null, or what went wrong: a code of Cloudflare's, or "failed". */
async function send(env, to, subject, text) {
  try {
    await env.EMAIL.send({ to, from: { email: env.DOMAIN_MAIL_FROM, name: "zpkg" }, subject, text });
    return null;
  } catch (error) {
    console.error("message failed", error.code ?? error);
    return error.code ?? "failed";
  }
}

/** It does not name the account, because people choose their own names, and those could say anything. */
const message = (why, code) => `${why}

If that is you, this is the code:

${code}

It works for ${EMAIL_CODE_SECONDS / 60} minutes, and only for this.

If you do not know about this, do nothing and do not pass the code on. Nothing happens without it.
`;

/** Ask for the passkey when the codes from the inboxes are right. They go along, because they are used only at the end. */
async function passkeyPage(env, user, change, form) {
  const passkeys = await passkeysOf(env.DB, user.id);
  const fields = { ...change.fields, ...Object.fromEntries(codesIn(form, change.inboxes).map(([, code], index) => [fieldOf(index), code])) };
  const options = askFor(env, await newChallenge(env.DB, `email:${change.purpose}`, user.id), passkeys.map(({ id }) => id));
  return page(
    change.title,
    `${change.text}${passkeyForm("/account/emails/confirm", "Confirm with my passkey", options, fields)}<p><a href="/account#emails">Cancel</a></p>`,
    { user, script: PASSKEY_SCRIPT },
  );
}

export async function confirmChange(context) {
  const { env, user, form } = context;
  const change = await changeIn(context);
  if (change.answer) return change.answer;
  const checked = await checkEmailCodes(env.DB, user.id, change.purpose, codesIn(form, change.inboxes));
  if (!checked) return askPage(env, user, change, { message: WRONG_MAIL, status: 400 });
  if (form.get("with") === "passkey") return passkeyPage(env, user, change, form);
  const answer = answerIn(form);
  if (answer) {
    if (!(await usePasskey(env.DB, `email:${change.purpose}`, user.id, answer, siteOf(env)))) {
      return askPage(env, user, change, { message: "Your passkey did not confirm it. Try again.", status: 400 });
    }
  } else {
    const refused = await appCodeProblem(env, user, form.get("code"));
    if (refused) return askPage(env, user, change, { message: refused.reason, status: refused.status });
  }
  // Last, so that a mistyped code from the app does not cost new messages.
  if (!(await useEmailCodes(env.DB, checked))) return askPage(env, user, change, { message: WRONG_MAIL, status: 400 });
  return (await change.apply()) ?? redirect("/account#emails");
}

/** A service that came back and has never opened the account. It is kept until the change is confirmed. */
export async function askForService(env, user, person) {
  const secret = await keepSignup(env.DB, person);
  await keepChoice(env.DB, secret, { connect: user.id });
  const form = new Map([["kind", "service"], ["secret", secret]]);
  const change = await changeIn({ env, user, form });
  return change.answer ?? mailAndAsk(env, user, change);
}

const stopPage = (user, title, html, status = 200) => page(title, html, { user, status });
const nothingWaits = (user) => stopPage(user, "Nothing is waiting", '<p>It was stopped already, or it is over. <a href="/account#emails">Look at your account</a></p>', 404);

/** Where the link in the warning leads. Only the button stops it, because mail scanners open links too. */
export async function askToStop({ env, url, user }) {
  const key = url.searchParams.get("key") ?? "";
  if (!(await canStop(env.DB, key))) return nothingWaits(user);
  return stopPage(
    user,
    "Keep your primary email",
    `<p>Somebody wants to replace the primary email of your account, and says that they cannot read its inbox. Stop it if that was not you.</p>
     <form method="post" action="/account/emails/stop">${hidden({ key })}<button>Stop it</button></form>`,
  );
}

/** From that page, or from "Account". A session is enough, because it only keeps what is there. */
export async function stopLost({ env, form, user }) {
  const key = form?.get("key");
  if (!key) {
    if (!user) return redirect("/login?to=account");
    await stopWait(env.DB, { userId: user.id });
    return redirect("/account#emails");
  }
  if (!(await stopWait(env.DB, { secret: key }))) return nothingWaits(user);
  // The notice was read before the change stopped. This may be somebody else's account, with a wait of its own.
  if (user) user.lostInbox = await lostInbox(env.DB, user.id);
  return stopPage(
    user,
    "Your primary email stays",
    `<p>Whoever tried this could sign in to your account, and could use your authenticator app or a passkey. If that was not you,
       <a href="/login?to=account">sign in</a>, connect another authenticator app, and remove the passkeys that you do not know.</p>`,
  );
}
