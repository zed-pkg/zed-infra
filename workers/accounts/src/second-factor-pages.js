/** The pages of the second step, and its part of the account page. */

// By its path, because the tests load each module as a file. It has no dependencies.
import { renderSVG } from "../../node_modules/uqr/dist/index.mjs";

import { OPERATOR_CONTACT } from "../../shared/contact.js";
import { RECOVERY_CODES } from "../../shared/second-factor.js";
import { avatar } from "./avatar.js";
import { day, escape, page } from "./pages.js";

const person = (account) => `<div class="card person">${avatar(account, 56)}<p><strong>${escape(account.login)}</strong></p></div>`;

const notice = (message) => (message ? `<p class="notice" role="alert">${escape(message)}</p>` : "");

const codeField = `<label>Code from the app <input class="code" name="code" required autofocus inputmode="numeric" autocomplete="one-time-code"
  pattern="[0-9]{3} ?[0-9]{3}" maxlength="7" title="Six digits"></label>`;

function howLong(seconds) {
  const [count, unit] = seconds < 90 ? [seconds, "second"] : seconds < 5400 ? [Math.ceil(seconds / 60), "minute"] : [Math.ceil(seconds / 3600), "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** What `checkCode` found, as text. */
export const codeProblem = ({ error, seconds = 0 }) =>
  ({
    wrong: "That code is not right. Enter the one that the app shows now.",
    used: "That code was used already. Wait for the next one.",
    wait: `There were too many wrong codes. Try again in ${howLong(seconds)}.`,
  })[error];

/** `result` is from `checkCode`. */
export function codePage(account, { label }, result = {}) {
  const { error } = result;
  const message = error === "wait" ? `${codeProblem(result)} Or use a recovery code.` : codeProblem(result);
  return page(
    "Enter your code",
    `${person(account)}${notice(message)}
     <p>Open your authenticator app. Enter the six digits for <strong>zpkg: ${escape(label)}</strong>.</p>
     <form method="post" action="/verify">${codeField}<button>Sign in</button></form>
     <p><a href="/choose">Choose another account</a></p>
     <details><summary>I do not have my phone</summary>
       <p>Enter one of the recovery codes that you saved when you connected the app. Each works once.</p>
       <form method="post" action="/verify"><label>Recovery code <input name="code" required maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
         <button>Sign in with a recovery code</button></form>
       <p>No recovery codes either? Write to <a href="mailto:${OPERATOR_CONTACT}">${OPERATOR_CONTACT}</a>.</p></details>`,
    { status: error ? (error === "wait" ? 429 : 400) : 200 },
  );
}

/**
 * Ask for the code that we mail to the account's primary address. `email` is
 * null when the person may not see which one that is. `sent` is false before
 * the first message.
 */
export function inboxPage(account, { service, email, sent, message, status = 200 }) {
  const inbox = email ? `<strong>${escape(email)}</strong>` : "the primary address of this account";
  const send = (label) => `<form method="post" action="/verify/email/send"><button>${label}</button></form>`;
  return page(
    "Check your email",
    `${person(account)}${notice(message)}
     <p>This account was never opened with this ${escape(service)} account before. So we ask once for a code from ${inbox}.</p>
     ${sent
       ? `<p>We sent six digits there. They work for 10 minutes. Look in the spam folder too.</p>
     <form method="post" action="/verify/email"><label>Code from the email <input class="code" name="code" required autofocus inputmode="numeric"
       autocomplete="off" pattern="[0-9]{3} ?[0-9]{3}" maxlength="7" title="Six digits"></label><button>Continue</button></form>
     ${send("Send a new code")}`
       : send("Send me a code")}
     <p>You cannot read that inbox? <a href="/login">Sign in the way you did before</a>. Then you can change the address under "Account". <a href="/choose">Or choose another account</a>.</p>`,
    { status },
  );
}

/** Connect an app. `account` is who signs in, or null for a new account. `user` has one and replaces their app. */
export function setupPage({ text, address }, { account, user, message }) {
  const why = user
    ? "<p>Your present app works until you enter a code from the new one.</p>"
    : `<p>${account ? "Every account now needs an authenticator app. Yours has none yet." : "Your account is created when you enter the first code."}
         Once the app is connected, every sign-in takes a code from it.</p>`;
  return page(
    "Connect an authenticator app",
    `${account ? person(account) : ""}${notice(message)}${why}
     <ol><li>Install an authenticator app on your phone, such as Authy, Google Authenticator or 1Password.</li>
       <li>Scan this picture with it, or <a href="${escape(address)}">open it in an app on this device</a>.
         <div class="qr" role="img" aria-label="QR code for your authenticator app">${renderSVG(address, { ecc: "M", border: 4 })}</div>
         Or type this key into the app: <code>${text.match(/.{1,4}/g).join(" ")}</code></li>
       <li>Enter the six digits that the app shows.
         <form method="post" action="${user ? "/account/authenticator/check" : "/verify"}">${codeField}<button>Connect</button></form></li></ol>
     <p class="note">The picture and the key are secret: whoever has them can make your codes.</p>
     <p><a href="${user ? "/account" : account ? "/choose" : "/"}">Cancel</a></p>`,
    { user, status: message ? 400 : 200 },
  );
}

/** The only time that these codes are shown. */
export function recoveryPage(codes, { user = null, next, cookies = [] }) {
  return page(
    "Save your recovery codes",
    `<p>If you lose your phone, one of these codes lets you in instead. Each works once. Keep them in a password manager or print them.
       We cannot show them again${user ? ", and earlier ones no longer work" : ""}.</p>
     <pre>${codes.join("\n")}</pre>
     <p><a class="button" href="${next}">I have saved them</a></p>`,
    { user, cookies },
  );
}

export function authenticatorPart({ label, added_at: since, recovery }) {
  return `<h2 id="authenticator">Your authenticator app</h2>
     <p>Every sign-in with a service takes a code from it. The app shows it as <strong>zpkg: ${escape(label)}</strong>. Connected on ${day(since)}.</p>
     <p${recovery < 3 ? ' class="notice"' : ""}>You have ${recovery} of ${RECOVERY_CODES} recovery codes left, for when you do not have your phone.</p>
     <div class="buttons"><form method="post" action="/account/authenticator"><button>Connect another app instead</button></form>
       <form method="post" action="/account/recovery"><button>Make new recovery codes</button></form></div>`;
}
