/**
 * auth.zpkg.net: sign in with GitHub, then create and revoke registry tokens.
 *
 * There are no passwords. GitHub is asked for no permissions at all: only the
 * public profile's permanent id is used, and its access token is dropped as
 * soon as that id is read.
 */

import {
  accountOverview,
  createSession,
  createToken,
  endSession,
  randomSecret,
  revokeToken,
  SESSION_SECONDS,
  sessionUser,
  sha256Text,
  signIn,
} from "../../shared/registry-db.js";

const SESSION_COOKIE = "__Host-zpkg_session";
const LOGIN_COOKIE = "__Host-zpkg_login";
const LOGIN_SECONDS = 600;
const MAX_FORM_BYTES = 4096;
const TOKEN_DAYS = [30, 90, 365];

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'",
  // Not "no-referrer": with that, browsers send "Origin: null" with our own
  // forms, and the check below refuses them.
  "referrer-policy": "same-origin",
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const handler = ROUTES[`${request.method} ${url.pathname}`];
    if (!handler) return page("Not found", "<p>There is nothing here.</p>", 404);
    // Browsers send Origin on every form post, so this stops another site
    // from posting with the visitor's cookie.
    if (request.method === "POST" && request.headers.get("origin") !== env.PUBLIC_URL) {
      return page("Refused", "<p>This form was sent from another site.</p>", 403);
    }
    try {
      return await handler(request, env, url);
    } catch (error) {
      console.error("accounts request failed", error);
      return page("Try again shortly", "<p>Something went wrong on our side. Nothing was changed.</p>", 503);
    }
  },
};

const ROUTES = {
  "GET /": home,
  "GET /login": login,
  "GET /callback": callback,
  "POST /logout": logout,
  "POST /tokens": newToken,
  "POST /tokens/revoke": dropToken,
};

async function home(request, env) {
  const user = await currentUser(request, env);
  if (!user) {
    return page(
      "Sign in to zpkg",
      `<p>An account lets you claim an org and publish packages. Installing public packages needs no account.</p>
       <p><a class="button" href="/login">Sign in with GitHub</a></p>
       <p class="note">We read only your public GitHub name and id.</p>`,
    );
  }
  const { orgs, tokens } = await accountOverview(env.DB, user.id);
  return page(`Signed in as ${escape(user.login)}`, overviewHtml(orgs, tokens));
}

async function login(_request, env) {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return page("Sign-in is not set up yet", "<p>Installing packages works without an account.</p>", 503);
  }
  const state = randomSecret();
  const verifier = randomSecret();
  const target = new URL("https://github.com/login/oauth/authorize");
  target.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${env.PUBLIC_URL}/callback`,
    state,
    code_challenge: hexToBase64Url(await sha256Text(verifier)),
    code_challenge_method: "S256",
  }).toString();
  return redirect(target.href, [cookie(LOGIN_COOKIE, `${state}.${verifier}`, LOGIN_SECONDS)]);
}

async function callback(request, env, url) {
  const [state, verifier] = (readCookie(request, LOGIN_COOKIE) ?? "").split(".");
  const code = url.searchParams.get("code");
  const clear = cookie(LOGIN_COOKIE, "", 0);
  if (!state || !verifier || !code || url.searchParams.get("state") !== state) {
    return page("Sign-in did not finish", '<p>It expired or was cancelled. <a href="/login">Start again</a>.</p>', 400, [clear]);
  }
  const profile = await githubProfile(env, code, verifier);
  if (!profile) {
    return page("GitHub did not confirm the sign-in", '<p><a href="/login">Start again</a>.</p>', 502, [clear]);
  }
  const userId = await signIn(env.DB, { provider: "github", subject: String(profile.id), login: profile.login });
  if (!userId) return page("This account is disabled", "<p>Contact the registry operator.</p>", 403, [clear]);
  const session = await createSession(env.DB, userId);
  return redirect("/", [clear, cookie(SESSION_COOKIE, session, SESSION_SECONDS)]);
}

async function githubProfile(env, code, verifier) {
  const exchanged = await githubJson("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      code_verifier: verifier,
      redirect_uri: `${env.PUBLIC_URL}/callback`,
    }),
  });
  if (typeof exchanged?.access_token !== "string") return null;
  const profile = await githubJson("https://api.github.com/user", {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${exchanged.access_token}`,
      "user-agent": "zpkg-accounts",
    },
  });
  return Number.isSafeInteger(profile?.id) && typeof profile.login === "string" ? profile : null;
}

async function githubJson(url, init) {
  try {
    const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(8000) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function logout(request, env) {
  const session = readCookie(request, SESSION_COOKIE);
  if (session) await endSession(env.DB, session);
  return redirect("/", [cookie(SESSION_COOKIE, "", 0)]);
}

async function newToken(request, env) {
  const user = await currentUser(request, env);
  if (!user) return redirect("/");
  const form = await readForm(request);
  const result = await createToken(env.DB, user.id, {
    name: form?.get("name") ?? "",
    org: form?.get("org") || null,
    days: Number(form?.get("days")),
    scopes: form?.getAll("scope") ?? [],
  });
  if (result.error) {
    const reason = {
      invalid_name: "Give the token a name of up to 64 characters.",
      invalid_expiry: "Choose how long the token lasts.",
      invalid_scope: "Choose what the token may do.",
      claim_needs_all_orgs: "Only a token for all your orgs can claim a new one.",
      not_a_member: "You do not belong to that org.",
      too_many_tokens: "You have too many active tokens. Revoke one first.",
    }[result.error];
    return page("The token was not created", `<p>${reason} <a href="/">Go back</a>.</p>`, 400);
  }
  return page(
    "Copy your token now",
    `<p>It is shown only once.</p><pre>${escape(result.secret)}</pre>
     <p>Run <code>zed auth import-token</code> and paste it. In CI, store it as a secret instead.</p>
     <p><a href="/">Done</a></p>`,
  );
}

async function dropToken(request, env) {
  const user = await currentUser(request, env);
  if (!user) return redirect("/");
  await revokeToken(env.DB, user.id, (await readForm(request))?.get("id") ?? "");
  return redirect("/");
}

async function currentUser(request, env) {
  return sessionUser(env.DB, readCookie(request, SESSION_COOKIE));
}

async function readForm(request) {
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (!(length <= MAX_FORM_BYTES)) return null;
  return request.formData().catch(() => null);
}

function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null;
  }
  return null;
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function hexToBase64Url(hex) {
  const bytes = hex.match(/../g).map((pair) => Number.parseInt(pair, 16));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function redirect(location, cookies = []) {
  const headers = new Headers({ ...SECURITY_HEADERS, location });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(null, { status: 303, headers });
}

function escape(text) {
  return String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function overviewHtml(orgs, tokens) {
  const orgRows = orgs.map(
    ({ org, role, verified_by: proof }) =>
      `<li><code>@${escape(org)}</code> ${escape(role)}, ${proof ? `verified by ${escape(proof)}` : "not verified"}</li>`,
  );
  const tokenRows = tokens.map(
    (token) => `<li>${escape(token.name)}, ${token.org ? `only <code>@${escape(token.org)}</code>` : "all your orgs"},
      may ${escape(token.scopes.replaceAll(" ", ", "))},
      until ${new Date(token.expires_at * 1000).toISOString().slice(0, 10)}
      <form method="post" action="/tokens/revoke"><input type="hidden" name="id" value="${escape(token.id)}"><button>Revoke</button></form></li>`,
  );
  return `<h2>Orgs</h2>
    ${orgRows.length ? `<ul>${orgRows.join("")}</ul>` : "<p>None yet. Claim one with <code>zed org claim NAME</code> and a token that may claim orgs.</p>"}
    <h2>Tokens</h2>
    ${tokenRows.length ? `<ul>${tokenRows.join("")}</ul>` : "<p>None yet.</p>"}
    <h2>New token</h2>
    <form method="post" action="/tokens">
      <label>Name <input name="name" required maxlength="64" placeholder="My laptop"></label>
      <label>Works for <select name="org"><option value="">All my orgs</option>
        ${orgs.map(({ org }) => `<option value="${escape(org)}">@${escape(org)}</option>`).join("")}</select></label>
      <label>Lasts <select name="days">
        ${TOKEN_DAYS.map((days) => `<option value="${days}"${days === 90 ? " selected" : ""}>${days} days</option>`).join("")}</select></label>
      <fieldset><legend>May</legend>
        <label><input type="checkbox" name="scope" value="upload" checked> Publish new versions</label>
        <label><input type="checkbox" name="scope" value="yank"> Yank and restore versions</label>
        <label><input type="checkbox" name="scope" value="claim"> Claim new orgs</label></fieldset>
      <button>Create token</button>
    </form>
    <form method="post" action="/logout"><button>Sign out</button></form>`;
}

function page(title, body, status = 200, cookies = []) {
  const headers = new Headers({ ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8" });
  for (const value of cookies) headers.append("set-cookie", value);
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}
label{display:block;margin:.75rem 0}form{margin:.5rem 0}pre{padding:1rem;border:1px solid;overflow:auto}.note{opacity:.7}
input,select,button,.button{font:inherit;padding:.3rem .6rem}.button{border:1px solid;border-radius:.3rem;text-decoration:none;color:inherit}
</style><h1>${title}</h1>${body}</html>`,
    { status, headers },
  );
}
