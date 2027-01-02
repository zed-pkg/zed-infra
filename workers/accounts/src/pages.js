/** The HTML of app.zpkg.net. The only scripts are those in last-sign-in.js, loading.js, live-search.js and passkey-script.js. */

import { createHash } from "node:crypto";

import { OPERATOR_CONTACT } from "../../shared/contact.js";
import { contactIn, SEEN } from "../../shared/org-privacy.js";
import { collisionKey, orgName, packageName, reversed } from "../../shared/package-segment.js";
import { addressChoice, contactSection, NO_ADDRESS } from "./contact-pages.js";
import { icon } from "./icons.js";
import { iconPart } from "./icon-pages.js";
import { withLogo } from "./logos.js";
import { ICON_LINKS, MARK } from "./site-icon.js";
import { LAST_SIGN_IN, LAST_SIGN_IN_SCRIPT } from "./last-sign-in.js";
import { keysSection } from "./key-pages.js";
import { LOADING, LOADING_SCRIPT, LOADING_STYLE } from "./loading.js";
import { inviteNotices, membersSection } from "./member-pages.js";
import { movedNote, moveLinks, openMoves } from "./move-pages.js";
import { notices } from "./transfer-pages.js";
import { avatar, AVATARS, AVATARS_SHOWN } from "./avatar.js";
import { addressesOf, EMAIL_PROVIDER } from "../../shared/account-emails.js";
import { LOST_INBOX_DAYS, LOST_INBOX_OPEN_DAYS } from "../../shared/lost-inbox.js";
import { CONTROL_FILE, controlLine } from "../../shared/repo-control.js";
import { SCOPE_GROUPS, SCOPE_MEANING } from "../../shared/token-scopes.js";
import { MAX_USERNAME, MIN_USERNAME } from "../../shared/usernames.js";
import { providerName } from "./providers.js";
import { scanSection } from "./scan-section.js";
import { filesHref } from "./package-files.js";
import { passkeysPart } from "./passkeys.js";
import { authenticatorPart } from "./second-factor-pages.js";

const TOKEN_DAYS = [30, 90, 365];

/** The same on every page, so that the content security policy can name its hash. Other scripts run only on the pages that name theirs too. */
const SCRIPT = `${LAST_SIGN_IN_SCRIPT}\n${LOADING_SCRIPT}`;
const SCRIPT_HASH = `'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`;

const policy = (scripts, more = "") =>
  `default-src 'none'; script-src ${scripts};${more} style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": policy(SCRIPT_HASH),
  // Not "no-referrer": with that, browsers send "Origin: null" with our own
  // forms, and the check in index.js refuses them.
  "referrer-policy": "same-origin",
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
};

export function escape(text) {
  return String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function redirect(location, cookies = []) {
  const headers = new Headers({ ...SECURITY_HEADERS, location });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(null, { status: 303, headers });
}

/** `title` is text, `body` is HTML. `open` is a page that people also see without signing in, and `script` is one more script, as `{ text, hash }`, with `connects` if it loads something from this site. `logo` is HTML for the heading. */
export function page(title, body, { status = 200, cookies = [], user = null, open = false, script = null, logo = "" } = {}) {
  const headers = new Headers({ ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
  if (script) headers.set("content-security-policy", policy(`${SCRIPT_HASH} ${script.hash}`, script.connects ? " connect-src 'self';" : ""));
  for (const value of cookies) headers.append("set-cookie", value);
  const visitor = open ? '<nav><a href="/packages">Packages</a> <a href="/organizations">Organizations</a> <a href="/releases">Releases</a> <a href="/mcp">AI tools</a> <a href="/">Sign in</a> <a href="/signup">Sign up</a></nav>' : "";
  const nav =
    user &&
    `<nav><a href="/packages">Packages</a> <a href="/organizations">Organizations</a> <a href="/releases">Releases</a> <a href="/">Your packages</a>
     <a href="/orgs">Your organizations</a> <a href="/publish">Publish</a> <a href="/tokens">Tokens</a> <a class="who" href="/account">${avatar(user, 24)}Account</a>
     <a href="/mcp">AI tools</a>
     <form method="post" action="/logout"><button>Sign out ${escape(user.login)}</button></form></nav>`;
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escape(title)} · zpkg</title>${ICON_LINKS}<style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:48rem;margin:2rem auto;padding:0 1rem}
nav{display:flex;flex-wrap:wrap;gap:1rem;align-items:center;margin-bottom:2rem}nav form{margin:0 0 0 auto}
h1{overflow-wrap:anywhere}label{display:block;margin:.75rem 0}form{margin:.5rem 0}td form{margin:0}
pre{padding:1rem;border:1px solid;overflow:auto}.note{opacity:.7}.notice{border:1px solid;padding:.5rem 1rem}.wide{overflow-x:auto}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.4rem .8rem .4rem 0;border-bottom:1px solid #8884}
.buttons{display:flex;flex-wrap:wrap;gap:.5rem}.qr{width:15rem;max-width:100%}.qr svg{display:block}.code{font-size:1.4rem;letter-spacing:.2em;width:9em}
.providers{flex-direction:column;max-width:20rem;list-style:none;padding:0}
.providers .button{display:flex;align-items:center;gap:.75rem;padding:.6rem .9rem;width:100%;background:none;cursor:pointer}.providers form{margin:0}.providers .used{border-width:2px;font-weight:600}
.logo{flex:none;border-radius:20%;object-fit:contain}img.logo{background:#fff}h1 .logo,p>.logo{vertical-align:-.3em}h1 .logo{margin-right:.6rem}.named{display:flex;gap:.6rem;align-items:flex-start}.named>div{min-width:0;overflow-wrap:anywhere}
.tabs{gap:0;border-bottom:1px solid #8888}.tabs a{padding:.5rem .9rem;color:inherit;text-decoration:none;border-bottom:3px solid #0000;margin-bottom:-1px}.tabs a:hover{border-color:#8888}.tabs [aria-current]{font-weight:600;border-color:#FF7A1A}
.ways{list-style:none;padding:0}.ways li{border:1px solid #8888;border-radius:.3rem;padding:.8rem 1rem;margin:.6rem 0}
.mark a{display:inline-flex;align-items:center;gap:.5rem;font-weight:700;text-decoration:none;color:inherit}
.who{display:inline-flex;align-items:center;gap:.4rem}.avatar{flex:none;vertical-align:middle}.person{display:flex;gap:1rem;align-items:flex-start}.person p,.person ul{margin:.2rem 0}
.card{border:1px solid #8888;border-radius:.3rem;padding:1rem;margin:1rem 0}.avatars button{padding:.3rem;line-height:0}.avatars [disabled]{outline:3px solid;opacity:1}
input,select,button,.button{font:inherit;padding:.3rem .6rem;max-width:100%;box-sizing:border-box}.button{border:1px solid;border-radius:.3rem;text-decoration:none;color:inherit}
${LOADING_STYLE}
</style>${MARK}${nav ?? visitor}${notices(user?.notices ?? [])}${inviteNotices(user?.invites ?? [])}${openMoves(user?.moves ?? [])}${lostNotice(user?.lostInbox)}<h1>${logo}${escape(title)}</h1>${body}${LOADING}<script>${SCRIPT}</script>${script ? `<script>${script.text}</script>` : ""}</html>`,
    { status, headers },
  );
}

/** Shown on every page, for somebody who does not read the warning that we mailed. */
function lostNotice(lost) {
  if (!lost) return "";
  const when = lost.ready ? `The wait is over. <a href="/account#emails">Finish it under "Account"</a>` : `It can change from ${day(lost.ready_at)} on`;
  return `<div class="notice"><p>Somebody in this account cannot read the inbox of <strong>${escape(lost.old_email)}</strong> and wants
     <strong>${escape(lost.new_email)}</strong> as the primary email. ${when}.</p>
     <form method="post" action="/account/emails/stop"><button>Stop it</button></form></div>`;
}

export function problem(title, reason, back, user, status = 400) {
  return page(title, `<p>${escape(reason)}</p><p><a href="${escape(back)}">Go back</a></p>`, { status, user });
}

const WHAT_WE_READ = `We read only your name, your id there and your email addresses. We keep those that the service has verified, to recognize you and to
       show them to you under "Account".
       This browser remembers your name and address, to show them when you sign in next time.`;

/** One button for each service. `path` is "/login" or "/signup", `to` is where it leads, and `more` is HTML for the end of the list. */
function serviceButtons(providers, path, label, to, more = "") {
  const buttons = providers.map(
    ({ key, name }) => `<li><a class="button" data-with="${key}" href="${path}?with=${key}${to && `&amp;to=${escape(to)}`}">${icon(key)}${label} with ${escape(name)}</a></li>`,
  );
  return `<ul class="buttons providers">${buttons.join("")}${more}</ul>`;
}

const notSetUp = () => page("Sign-in is not set up yet", "<p>Installing packages works without an account.</p>", { status: 503 });

/** Nothing to sign in with means that none is set up. */
export function signInPage(providers, to) {
  if (providers.length === 0) return notSetUp();
  const passkey = `<li><a class="button" href="/passkey${to && `?to=${escape(to)}`}">${icon("passkey")}Sign in with a passkey</a></li>`;
  return page(
    "Sign in to zpkg",
    `<p>You need an account to publish packages, claim an organization and manage them here.
       Only installing public packages works without one.</p>
     ${LAST_SIGN_IN}${serviceButtons(providers, "/login", "Sign in", to, passkey)}
     <p>New here? <a href="/signup${to && `?to=${escape(to)}`}">Sign up</a>.</p>
     <p class="note">It does not matter which one you choose: the same email address leads to the same accounts. ${WHAT_WE_READ}</p>`,
    { open: true },
  );
}

export function signUpPage(providers, to) {
  if (providers.length === 0) return notSetUp();
  return page(
    "Sign up for zpkg",
    `<p>An account lets you publish packages and claim an organization. There is no password: you sign in with a service that you
       use already, and enter a code from an authenticator app such as Authy on your phone.</p>
     ${serviceButtons(providers, "/signup", "Sign up", to)}
     <p>Do you have an account? <a href="/login${to && `?to=${escape(to)}`}">Sign in</a>.</p>
     <p class="note">A new account needs an email address that the service has verified. You can add more services later. ${WHAT_WE_READ}</p>`,
    { open: true },
  );
}

const USERNAME_REFUSALS = {
  invalid_username: `A username has ${MIN_USERNAME} to ${MAX_USERNAME} lower-case letters, digits and single hyphens, with at least one letter.`,
  username_reserved: "Nobody can have that username, because people could take it for zpkg or a well-known company.",
  username_taken: "Somebody has that username already, or had it before.",
  username_is_org: "There is an organization with that name, and only its members can have it as a username.",
  changed_recently: "You changed your username less than 30 days ago.",
};

const usernameField = (username, error) => `${error ? `<p class="notice" role="alert">${USERNAME_REFUSALS[error]}</p>` : ""}
  <label>Username <input name="username" required value="${escape(username)}" minlength="${MIN_USERNAME}" maxlength="${MAX_USERNAME}"
    autocomplete="username" autocapitalize="none" spellcheck="false"></label>
  <p class="note">${USERNAME_REFUSALS.invalid_username} Members of your organizations see it, and everybody does next to a comment that you write. It is no claim to the organization of that name.</p>`;

/** For somebody who signed in with a service. `another` is true when they have an account already. */
export function createAccountPage({ login }, service, { username, error, another }) {
  return page(
    another ? "Create another account" : "Create your account",
    `<p>You are signed in at ${escape(service)} as <strong>${escape(login)}</strong>${another ? "." : ", and there is no zpkg account for that yet."}</p>
     <form method="post" action="/signup">${another ? hidden({ another: "yes" }) : ""}${usernameField(username, error)}
       <p>Next you connect an authenticator app on your phone. Every sign-in takes a code from it.</p>
       <button>Create account</button></form>
     ${another
       ? '<p><a href="/choose">Use an account that you have</a></p>'
       : `<p>Do you have an account already? <a href="/login">Sign in the way you did before</a>. Then you can add ${escape(service)} under
       "Account". Or <a href="/signup?other=yes">sign up with another service</a>.</p>`}
     <p class="note">${WHAT_WE_READ}</p>`,
    { status: error ? 400 : 200 },
  );
}

/** `until` is when it can be changed again, or null for now. */
export function usernamePage(user, { username, to, until, error }) {
  const later = until === null ? "" : `<p>You can change your username again on ${day(until)}.</p>`;
  return page(
    user.username ? "Change your username" : "Pick a username",
    `${user.username
      ? `<p>Your username is <strong>${escape(user.username)}</strong>. You can change it once in 30 days. Nobody else can take your old one.</p>`
      : "<p>Each account now has a username of its own, so that you and others can tell accounts apart.</p>"}
     ${later || `<form method="post" action="/account/username">${hidden({ to })}${usernameField(username, error)}<button>Save</button></form>`}
     <p><a href="${user.username ? "/account" : to ? `/${escape(to)}` : "/"}">${user.username ? "Go back" : "Not now"}</a></p>`,
    { user, status: error ? 400 : 200 },
  );
}

/** On the way to a provider, from one of our own forms. */
export function continuePage(user, name, href, cookies) {
  return page(
    `Add ${name}`,
    `<p>${escape(name)} will ask you to sign in there. Whoever can use that account can then sign in here as you.</p>
     <p><a class="button" href="${escape(href)}">Continue to ${escape(name)}</a> <a href="/account">Cancel</a></p>`,
    { user, cookies },
  );
}

/** Which account to sign in to. This comes before the code, so it shows no more than `describeAccounts` allows. `emails` are those of the sign-in, `accounts` are from `describeAccounts`, and `limit` is HTML that says why there cannot be another one. */
export function choosePage({ login }, emails, service, accounts, limit) {
  const list = (items) => `<ul>${items.map((email) => `<li><strong>${escape(email)}</strong></li>`).join("")}</ul>`;
  const cards = accounts.map(
    (account) => `<div class="card person">${avatar(account, 56)}<div><strong>${escape(account.login)}</strong>
      ${account.emails.length ? list(account.emails) : ""}
      <form method="post" action="/choose">${hidden({ account: account.id })}<button>Use this account</button></form></div></div>`,
  );
  return page(
    "Choose an account",
    `<p>You are signed in at ${escape(service)} as <strong>${escape(login)}</strong>${
       emails.length ? `, with these verified email addresses:</p>${list(emails)}` : ", without a verified email address.</p>"
     }
     <p>${accounts.length === 1 ? "You have an account here already." : "These accounts here are yours."} Next we ask for a code from your authenticator app.</p>
     ${cards.join("")}
     ${limit ? `<p class="note">${limit}</p>` : `<form method="post" action="/choose">${hidden({ account: "new" })}<button>Create another account</button></form>`}
     <p>Not the one you are looking for? <a href="/login">Use another service</a>.</p>`,
  );
}

const sourceOf = (provider) => (provider === EMAIL_PROVIDER ? "added by you" : providerName(provider));
const addressHtml = ([email, providers]) => `<strong>${escape(email)}</strong> <span class="note">${escape([...providers].map(sourceOf).join(", "))}</span>`;

/** Adding an address, and choosing the main one of several. `held` are those that wait. */
/** For somebody who cannot read the inbox of `primary`. `lost` is what waits already, or null. */
function lostPart(primary, lost) {
  const form = (fields, more, label) => `<form method="post" action="/account/emails">${hidden({ kind: "lost", ...fields })}${more}<button>${label}</button></form>`;
  if (lost) {
    const until = day(lost.ready_at + LOST_INBOX_OPEN_DAYS * 86400);
    return `<h3>You cannot read your primary inbox</h3><p><strong>${escape(lost.new_email)}</strong> can become your primary email ${
      lost.ready ? `now, until ${until}.</p>${form({ email: lost.new_email }, "", "Finish")}` : `from ${day(lost.ready_at)} until ${until}.</p>`
    }`;
  }
  return `<details><summary>I cannot read the inbox of ${escape(primary)} any more</summary>
     <p>Another address can take its place after ${LOST_INBOX_DAYS} days. It takes a code from the new inbox, and your authenticator app or a passkey, now and again at the end.
       We warn the old address, and whoever reads it can stop this.</p>
     ${form({}, '<label>New primary email <input name="email" type="email" required maxlength="254" autocomplete="email"></label>', "Continue")}</details>`;
}

function emailsPart([first, ...others], held, canMail, lost) {
  const takes = `It takes ${canMail && first ? `a code that we send to <strong>${escape(first[0])}</strong>, and ` : ""}your authenticator app or a passkey.`;
  const waiting = held.length
    ? `<h3>Not used yet</h3><p>A service of yours has verified these. They open nothing here until you add them. ${takes}</p>
       <ul>${held.map((email) => `<li><form method="post" action="/account/emails">${hidden({ kind: "add", email })}<strong>${escape(email)}</strong> <button>Add</button></form></li>`).join("")}</ul>`
    : "";
  const choose = others.length
    ? `<h3>Change your primary email</h3><p>${takes}${canMail ? " The new address gets a code too." : ""}</p>
       <form method="post" action="/account/emails">${hidden({ kind: "primary" })}<label>New primary email <select name="email">${others
        .map(([email]) => `<option>${escape(email)}</option>`)
        .join("")}</select></label><button>Continue</button></form>`
    : "";
  const add = canMail
    ? `<form method="post" action="/account/emails">${hidden({ kind: "add" })}<label>Add another address <input name="email" type="email" required maxlength="254" autocomplete="email"></label>
         <button>Continue</button></form>`
    : `<p class="note">Adding an address with a code is not available yet. You can add a service below that has verified it.</p>`;
  return `<h2 id="emails">Your email addresses</h2>
     <p>A sign-in with any service that has verified one of these addresses can open this account, after the code from your authenticator app.</p>${add}${waiting}${choose}${canMail && first ? lostPart(first[0], lost) : ""}`;
}

/** `primary` is the address that the person chose, or null, and `canMail` says whether we can send codes. */
export function accountPage(user, identities, providers, { firstAvatar, authenticator, primary, canMail, passkeys = [] }) {
  const addresses = addressesOf(identities, primary);
  const [first, ...others] = addresses.map(addressHtml);
  const services = identities.filter(({ provider }) => provider !== EMAIL_PROVIDER);
  const held = [...new Set(identities.flatMap(({ emails }) => emails.filter((one) => one.held).map(({ email }) => email)))];
  const unseen = identities.filter(({ emails }) => emails.length === 0).map(({ provider }) => providerName(provider));
  const rows = services.map(
    (row) => `<tr><td>${escape(providerName(row.provider))}</td><td>${escape(row.login)}</td>
      <td>${row.added_at === null ? "" : day(row.added_at)}</td></tr>`,
  );
  const choices = Array.from({ length: AVATARS_SHOWN }, (_, n) => firstAvatar + n).filter((n) => n < AVATARS);
  const next = firstAvatar + AVATARS_SHOWN < AVATARS ? firstAvatar + AVATARS_SHOWN : 0;
  return page(
    "Your account",
    `<div class="person">${avatar(user, 72)}<div><p><strong>${escape(user.login)}</strong>
         <a href="/account/username">${user.username ? "Change username" : "Pick a username"}</a></p>
       <p>Primary email: ${first ?? "not known"}</p>
       ${others.length ? `<p>Other emails:</p><ul>${others.map((one) => `<li>${one}</li>`).join("")}</ul>` : ""}</div></div>
     ${unseen.length ? `<p class="notice">We have no verified email address from ${escape([...new Set(unseen)].join(", "))}. If you have one there, it appears here after your next sign-in with that service.</p>` : ""}
     <p><a href="/login?to=account">Switch to another account</a> or <a href="/signup?other=yes">create another one</a>.</p>
     ${emailsPart(addresses, held, canMail, user.lostInbox)}
     <h2 id="picture">Your picture</h2><form method="post" action="/account/avatar" class="buttons avatars">${choices
       .map((n) => `<button name="avatar" value="${n}" aria-label="Picture ${n + 1}"${n === user.avatar ? " disabled" : ""}>${avatar({ id: user.id, avatar: n }, 48)}</button>`)
       .join("")}</form><p><a href="/account?pictures=${next}#picture">Show others</a></p>
     ${authenticator ? authenticatorPart(authenticator) + passkeysPart(passkeys) : ""}
     <h2>You can sign in with</h2>${table(["Service", "Name there", "Since"], rows)}
     <p>If something here is not yours, <a href="https://github.com/zed-pkg/zed-infra/issues">tell the registry operator</a>.</p>
     ${providers.length ? "<h2>Add another</h2><p>For example if you have another email address there. One sign-in can belong to several accounts.</p>" : ""}
     <ul class="buttons providers">${providers
       .map(({ key, name }) => `<li><form method="post" action="/account/connect">${hidden({ with: key })}<button class="button">${icon(key)}Add ${escape(name)}</button></form></li>`)
       .join("")}</ul>`,
    { user },
  );
}

export function packagesPage(user, { items, more }, logos, offset, pageSize) {
  return page(
    "Your packages",
    items.length
      ? `<p>${CREATE_ORG}</p>${packageList({ items, more }, logos, "/", offset, pageSize)}`
      : `<p>None yet. <a href="/orgs">Claim an organization</a>, then <a href="/publish">publish your first package here</a>.
         To publish with <code>zed publish</code> instead, <a href="/tokens">create a token</a>.</p>`,
    { user },
  );
}

/** One page of packages, with links to the pages around it. `path` is the address of the list, and `logos` is from `logosOf`. */
export function packageList({ items, more }, logos, path, offset, pageSize) {
  const rows = items.map(
    (item) => `<tr><td>${withLogo(logos.package(item.org, item.name), `<a href="${packageHref(item.org, item.name)}"><code>${escape(packageName(item.org, item.name))}</code></a>
      ${item.description ? `<br><span class="note">${escape(item.description)}</span>` : ""}`)}</td>
      <td>${item.versions}</td><td>${day(item.updated_at)}</td></tr>`,
  );
  const pages = [
    offset > 0 && `<a href="${path}?after=${Math.max(0, offset - pageSize)}">Newer</a>`,
    more && `<a href="${path}?after=${offset + pageSize}">Older</a>`,
  ].filter(Boolean);
  return `${table(["Package", "Versions", "Last change"], rows)}<p>${pages.join(" · ")}</p>`;
}

export const repositoryLink = (url) =>
  /^https:\/\//.test(url ?? "") ? `<p><a rel="noreferrer nofollow" href="${escape(url)}">${escape(url)}</a></p>` : "";

/** Where people talk about a version. Already escaped, for an attribute. */
export const releaseHref = (org, name, version) => `/releases/${escape(org)}/${escape(name)}/${encodeURIComponent(version)}`;

/** `scan` is that of the version in the first row. An owner can change the icon. */
export function packagePage(user, found, scan, logos, isOwner) {
  const { org, name } = found;
  const rows = found.versions.map(
    (row) => `<tr><td><code>${escape(row.version)}</code>${row.yanked ? " (withdrawn)" : ` <a href="${filesHref(org, name, row.version)}">Files</a> <a href="${releaseHref(org, name, row.version)}">Comments</a>`}</td>
      <td>${day(row.received_at)}</td><td>${size(row.size)}</td><td>${row.publisher === null ? "" : escape(row.publisher)}</td>
      <td><form method="post" action="/packages/yank">${hidden({ org, name, version: row.version, yanked: row.yanked ? "no" : "yes" })}
        <button>${row.yanked ? "Restore" : "Withdraw"}</button></form></td></tr>`,
  );
  return page(
    packageName(org, name),
    `${movedNote(found)}${found.description ? `<p>${escape(found.description)}</p>` : ""}
     ${repositoryLink(found.repo_url)}
     <p>Organization <a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a></p>
     ${table(["Version", "Published", "Size", "By", ""], rows)}
     <p class="note">Nobody can newly install a withdrawn version. Projects that already have it in their lockfile
       keep working. You can restore it at any time.</p>
     ${isOwner ? iconPart({ org, name }, logos.package(org, name, 72), logos.hasOwn(org, name)) : ""}
     ${found.versions.length ? scanSection(found.versions[0].version, scan) : ""}
     ${moveLinks(found)}`,
    { user, logo: logos.package(org, name, 40) },
  );
}

/** Where to ask for a reserved name. `org` is what they tried to claim, if anything. */
function askForName(org = "") {
  const subject = encodeURIComponent(org ? `The name ${orgName(org)} on zpkg` : "A reserved name on zpkg");
  return `<a href="mailto:${OPERATOR_CONTACT}?subject=${escape(subject)}">${OPERATOR_CONTACT}</a> by email or Google Chat`;
}

export function notClaimedPage(user, org, { error, detail }, status) {
  if (error !== "org_reserved") return problem("The organization was not claimed", detail ?? "Try again shortly.", "/orgs", user, status);
  return page(
    "This name is reserved",
    `<p>Nobody can claim it without a code. If it is your company's or project's own name, write to ${askForName(org)}.
       Use an address at its own domain, so that we can see that you speak for it. We then send you a code.</p>
     <p><a href="/orgs">Go back</a></p>`,
    { user, status },
  );
}

/** The tabs of "Your organizations": one for each way to claim. Each is a link, `/orgs?tab=`, and the first one is plain `/orgs`. */
const ORG_TABS = { yours: "Yours", domain: "Claim with a domain", name: "Claim a short name", code: "Use a code" };

/** `tab` is a key of ORG_TABS. Anything else shows the first. `addresses` are those of the account, for the contact of a new org. */
export function orgsPage(user, orgs, proofs, providers, logos, addresses, operator = false, tab = "yours") {
  const rows = orgs.map(
    ({ org, role, verified_by: proof, contact_email: contact }) =>
      `<tr><td>${withLogo(logos.org(org), `<a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a>${contact === null && role === "owner" ? `<br><a class="note" href="/settings?org=${escape(org)}">Choose a contact email</a>` : ""}`)}</td><td>${escape(role)}</td><td>${proofText(proof, org)}</td></tr>`,
  );
  const shown = Object.hasOwn(ORG_TABS, tab) ? tab : "yours";
  const tabs = Object.entries(ORG_TABS).map(
    ([key, label]) => `<a href="/orgs${key === "yours" ? "" : `?tab=${key}`}"${key === shown ? ' aria-current="page"' : ""}>${label}</a>`,
  );
  const bodies = {
    yours: () => `${claims(orgs, proofs, addresses)}${rows.length ? table(["Organization", "Your role", "Ownership"], rows) : "<p>You are in no organization yet. Every package belongs to one.</p>"}${WAYS_TO_CLAIM}`,
    domain: () => `<p>If <code>acme.com</code> is yours, you can claim <code>com.acme</code>. The domain is the only proof you need.
       Its packages have names such as <code>com.acme.net.http</code>, without an <code>@</code>.</p>${DOMAIN_FORM}`,
    name: () => shortName(providers),
    code: () => `<p>Short names of well-known companies, other package registries and domain endings are reserved. If one is yours, write to ${askForName()},
       from an address at its own domain. You get a code to enter here.</p>
     <form method="post" action="/codes/use"><label>Code <input name="code" required maxlength="64" autocomplete="off" spellcheck="false"></label>
       <button>Use code</button></form>
     ${operator ? '<p><a href="/codes">Give a name to its owner</a></p>' : ""}`,
  };
  return page("Your organizations", `<nav class="tabs" aria-label="Your organizations">${tabs.join("")}</nav>${bodies[shown]()}`, { user });
}

/** Leads to the three ways to claim, which are on the first tab. */
export const CREATE_ORG = '<a class="button" href="/orgs#new">Create new org</a>';

const WAYS_TO_CLAIM = `<h2 id="new">Create new org</h2>
     <p>What do you have?</p>
     <ul class="ways"><li><a href="/orgs?tab=domain"><strong>A domain</strong></a><br>
       With <code>acme.com</code> you get <code>com.acme</code>.</li>
     <li><a href="/orgs?tab=name"><strong>An account on GitHub, GitLab or Bitbucket</strong></a><br>
       With an account <code>acme</code> and one more proof you get <code>@acme</code>.</li>
     <li><a href="/orgs?tab=code"><strong>A code from us</strong></a><br>
       For names that are reserved.</li></ul>`;

const DOMAIN_FORM = `<form method="get" action="/domains"><label>Domain <input name="domain" required maxlength="253" placeholder="acme.org" autocomplete="off"></label>
       <button>Continue</button></form>`;

/** A short name takes an account, and then a second account or a domain. */
const shortName = (providers) => `<p>For <code>@acme</code>, with packages such as <code>@acme.net.http</code>, show two things that have that name,
       both within an hour.</p>
     <h2>1. Show an account</h2>
     <p>Your own account or an organization that you own, named <code>acme</code>.</p>
     <ul class="buttons providers">${providers
       .map(({ key, name }) => `<li><a class="button" href="/show?with=${key}">${icon(key)}Show my ${escape(name)} names</a></li>`)
       .join("")}</ul>
     <p class="note">The service asks whether zpkg may read your organizations. We read once which ones you own. If a GitHub organization
       is missing, allow zpkg for it on GitHub's page, under "Organization access". A GitLab group has to be public.</p>
     <h2>2. Show a second account, or a domain</h2>
     <p>Either use another of the buttons above, or a domain of that name with any ending, such as <code>acme.com</code> or <code>acme.org</code>.</p>
     ${DOMAIN_FORM}
     <p class="note">Is the name reserved? Then you need <a href="/orgs?tab=code">a code</a>.</p>`;

/** What this person has shown in the last hour, by name, and what each name still needs. */
function claims(orgs, proofs, addresses) {
  const held = new Set(orgs.map(({ org }) => collisionKey(org)));
  const byName = new Map();
  for (const proof of proofs) {
    if (!held.has(proof.account)) byName.set(proof.account, [...(byName.get(proof.account) ?? []), proof]);
  }
  if (byName.size === 0) return "";
  const choice = addressChoice("contact", addresses);
  const rows = [...byName].map(([name, shown]) => {
    const claim = choice ? `<button name="org" value="${escape(name)}">Claim ${escape(orgName(name))}</button>` : "needs a contact email";
    const row = (next) => `<tr><td><code>${escape(name)}</code></td><td>${[...new Set(shown.map((proof) => escape(placeOf(proof))))].join("<br>")}</td><td>${next}</td></tr>`;
    if (shown.some(({ provider }) => provider === "domain")) return row(claim);
    const domain = shown.some(({ provider }) => provider === "dns");
    const hosts = new Set(shown.map(({ provider }) => provider).filter((provider) => provider !== "dns")).size;
    // Claims compare names as a domain would spell them.
    const next = name.includes("_") || name.includes(".")
      ? "cannot be claimed, because only letters, digits and hyphens count"
      : hosts > 1 || (domain && hosts === 1)
        ? claim
        : domain ? `needs an account of this name. ${GO_ON}` : `needs a domain of this name, or an account on a second host. ${GO_ON}`;
    return row(next);
  });
  // One form for all rows, so that the address is chosen once.
  return `<h2>Names you started to claim</h2><form method="post" action="/orgs">
     ${choice ? `<label>Contact email for a new organization ${choice}</label>
       <p class="note">Everybody can see it once the organization has published a package. You can hide it on the page of the organization after you claim it.</p>` : NO_ADDRESS}
     ${table(["Name", "You showed", ""], rows)}</form>
     <p class="note">What you showed counts for an hour.</p>${orgs.length ? "<h2>Your organizations</h2>" : ""}`;
}

const GO_ON = '<a href="/orgs?tab=name">Continue</a>';

const placeOf = ({ provider, subject, account }) => (["dns", "domain"].includes(provider) ? subject : `${HOSTS[provider] ?? provider}/${account}`);
const HOSTS = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" };

export function domainPage(user, { domain, name }, { host, text }, { notice, mailboxes = [] } = {}) {
  return page(
    `Show that ${domain} is yours`,
    `${notice ? `<p class="notice">${escape(notice)}</p>` : ""}
     ${mailboxes.length ? byMail(domain, mailboxes) : ""}
     <p>Add this TXT record where you manage the domain's DNS:</p>
     ${table(["Type", "Name", "Value"], [`<tr><td>TXT</td><td><code>${escape(host)}</code></td><td><code>${escape(text)}</code></td></tr>`])}
     <p class="note">Some providers add the domain by themselves. There the name is only <code>_zpkg</code>.</p>
     <form method="post" action="/domains">${hidden({ domain })}<button>Check now</button></form>
     <p>For an hour you can then claim <code>${escape(reversed(domain))}</code>, and it is one of the two proofs for <code>@${escape(name)}</code>. You can remove the record after you have claimed the name.
       <a href="/orgs">Go back</a></p>`,
    { user },
  );
}

const byMail = (domain, mailboxes) =>
  `<h2>With an email</h2><p>We send a code to an address that belongs to whoever runs the domain. Other addresses do not count.</p>
     <form method="post" action="/domains/mail">${hidden({ domain })}<label>Address <select name="mailbox">${mailboxes
       .map((mailbox) => `<option value="${mailbox}">${mailbox}@${escape(domain)}</option>`)
       .join("")}</select></label> <button>Send a code</button></form>
     <form method="post" action="/domains/code">${hidden({ domain })}<label>Code <input name="code" required maxlength="64" autocomplete="off" spellcheck="false"></label>
       <button>Use code</button></form>
     <h2>With a DNS record</h2>`;

export function orgPage(user, org, logos, membership, { isOwner = false, canTransfer = false, keys = [], comments = [], offset = 0, pageSize = 50 } = {}) {
  const activity = org.activity.map(
    (row) => `<tr><td>${day(row.at)}</td><td>${escape(row.actor)}</td>
      <td>${ACTIONS[row.action] ?? escape(row.action)}${/^(version|package|key|member|comment)\./.test(row.action) ? ` <code>${escape(row.subject)}</code>` : ""}</td></tr>`,
  );
  return page(
    orgName(org.slug),
    `<p>Ownership: ${proofText(org.verified_by, org.slug)}</p>
     ${contactSection(org.slug, contactIn(org), SEEN.filter((one) => org[one] === 1), isOwner)}
     <h2>Packages</h2>${org.packages.items.length ? packageList(org.packages, logos, `/orgs/${escape(org.slug)}`, offset, pageSize) : "<p>None yet.</p>"}
     <p><a class="button" href="/publish?org=${escape(org.slug)}">Publish a package</a></p>
     ${isOwner ? iconPart({ org: org.slug }, logos.org(org.slug, 72), logos.hasOwn(org.slug)) : ""}
     ${newComments(org.slug, comments)}
     <h2>Show that a repository is yours</h2>
     <p>A package names the repository of its code. To show that the repository belongs to this organization, add this line to its file
       <code>${escape(CONTROL_FILE)}</code>:</p><pre>${escape(controlLine(org.id))}</pre>
     ${keysSection(keys)}
     ${isOwner ? `<p><a href="/keys?org=${escape(org.slug)}">${keys.length ? "Change the signing keys" : "Sign the packages of this organization"}</a></p>` : ""}
     ${membersSection(org.slug, user.id, membership)}
     ${canTransfer ? `<p><a href="/transfers/new?org=${escape(org.slug)}">Hand this organization to somebody else</a></p>` : ""}
     <h2>Latest changes</h2>${table(["Date", "By", "Change"], activity)}`,
    { user, logo: logos.org(org.slug, 40) },
  );
}

/** What others wrote last on the releases of an org, for its members. */
function newComments(org, comments) {
  if (comments.length === 0) return "";
  const rows = comments.map(({ id, name, version, username, body, created_at: at }) => `<tr><td><a href="${releaseHref(org, name, version)}#c-${id}"><code>${escape(name)}</code> ${escape(version)}</a>
    <br><span class="note" dir="auto">${escape([...body].slice(0, 120).join(""))}${[...body].length > 120 ? "…" : ""}</span></td><td>${escape(username)}</td><td>${day(at)}</td></tr>`);
  return `<h2>New questions and comments</h2>${table(["On", "From", "Date"], rows)}`;
}

/** Ticked on a new token: what `zed publish` needs, or what an AI tool needs to search. */
const USUAL = ["packages:create", "packages:publish"];
const scopeBoxes = (ticked) =>
  SCOPE_GROUPS.map(
    ([group, scopes]) => `<fieldset><legend>${group}</legend>${Object.entries(scopes)
      .map(([scope, meaning]) => `<label><input type="checkbox" name="scope" value="${scope}"${ticked.includes(scope) ? " checked" : ""}> ${meaning} <code class="note">${scope}</code></label>`)
      .join("")}</fieldset>`,
  ).join("");

/** `forMcp` offers a token for an AI tool, which only needs to read. */
export function tokensPage(user, orgs, tokens, { forMcp = false } = {}) {
  const rows = tokens.map(
    (token) => `<tr><td>${escape(token.name)}</td>
      <td>${token.org ? `<code>${escape(orgName(token.org))}</code>` : "all your organizations"}</td>
      <td>${token.scopes.map((scope) => `<code title="${SCOPE_MEANING[scope]}">${scope}</code>`).join(" ")}</td><td>${day(token.expires_at)}</td>
      <td><form method="post" action="/tokens/revoke">${hidden({ id: token.id })}<button>Revoke</button></form></td></tr>`,
  );
  return page(
    "Your tokens",
    `${rows.length ? table(["Name", "Works for", "May", "Until", ""], rows) : "<p>None yet.</p>"}
     <h2>New token</h2>
     <form method="post" action="/tokens">
       <label>Name <input name="name" required maxlength="64" placeholder="My laptop"${forMcp ? ' value="AI tool"' : ""}></label>
       <label>Works for <select name="org"><option value="">All my organizations</option>
         ${orgs.map(({ org }) => `<option value="${escape(org)}">${escape(orgName(org))}</option>`).join("")}</select></label>
       <label>Lasts <select name="days">
         ${TOKEN_DAYS.map((days) => `<option value="${days}"${days === 90 ? " selected" : ""}>${days} days</option>`).join("")}</select></label>
       ${scopeBoxes(forMcp ? ["mcp:read"] : USUAL)}
       <p class="note">A token never does more than your own role in an organization allows. Without a tick under "MCP server", it does not work for <a href="/mcp">AI tools</a>.</p>
       <button>Create token</button></form>`,
    { user },
  );
}

export function newTokenPage(user, secret) {
  return page(
    "Copy your token now",
    `<p>It is shown only once.</p><pre>${escape(secret)}</pre>
     <p>Run <code>zed auth import-token</code> and paste it. In CI, store it as a secret instead. For an AI tool, <a href="/mcp">follow these steps</a>.</p>
     <p><a href="/tokens">Done</a></p>`,
    { user },
  );
}

const ACTIONS = {
  "member.invite": "invited somebody as",
  "member.uninvite": "took back an invitation as",
  "member.join": "joined as",
  "member.decline": "declined to join as",
  "member.role": "changed the role of",
  "member.remove": "removed",
  "member.leave": "left, and was",
  "org.claim": "claimed the organization",
  "org.give": "gave the organization to its owner",
  "org.code": "made a code for its owner",
  "comment.remove": "removed a comment on",
  "org.settings": "changed the contact or the privacy",
  "org.code.use": "took the organization with a code",
  "org.transfer.start": "offered the organization to somebody else",
  "org.transfer.approve": "agreed to take the organization",
  "org.transfer.done": "took over the organization",
  "org.transfer.cancelled": "cancelled the transfer",
  "org.transfer.declined": "declined the transfer",
  "org.transfer.stopped": "stopped the transfer",
  "org.transfer.expired": "got no answer to the transfer in time",
  "org.transfer.void": "could no longer hand the organization over",
  "org.icon": "changed the logo",
  "package.icon": "changed the icon of",
  "key.add": "added the signing key",
  "key.retire": "retired the signing key",
  "key.revoke": "reported as stolen the signing key",
  "package.move.start": "offered to move",
  "package.move.approve": "agreed to the move of",
  "package.move.done": "moved",
  "package.move.received": "took over",
  "package.move.cancelled": "cancelled the move of",
  "package.move.declined": "declined the move of",
  "package.move.stopped": "stopped the move of",
  "package.move.expired": "got no answer in time to the move of",
  "package.move.void": "could no longer move",
  "package.reopen": "opened the old name again:",
  "token.create": "created a token for this organization",
  "version.publish": "published",
  "version.yank": "withdrew",
  "version.unyank": "restored",
};

export function packageHref(org, name) {
  return `/packages/${encodeURIComponent(org)}/${encodeURIComponent(name)}`;
}

function proofText(proof, org) {
  if (!proof) return "not verified";
  if (proof === "operator") return "given by the registry operator";
  // An org from before domains were needed has only the account.
  return `proved with ${proof.split(" ").map((one) => proofPart(one, org)).join(" and ")}`;
}

function proofPart(proof, org) {
  const [provider, id] = proof.split(":");
  if (provider === "dns") return `the domain ${escape(id)}`;
  // The name it had when the org was claimed. The id never changes.
  return `${escape(HOSTS[provider] ?? provider)}/${escape(collisionKey(org))} (${escape(providerName(provider))} id ${escape(id.replace(/^group-/, ""))})`;
}

export const day = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
export const size = (bytes) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${(bytes / 1e6).toFixed(1)} MB`);

export function hidden(fields) {
  return Object.entries(fields)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escape(value)}">`)
    .join("");
}

export function table(heads, rows) {
  return `<div class="wide"><table><thead><tr>${heads.map((head) => `<th>${head}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
}
