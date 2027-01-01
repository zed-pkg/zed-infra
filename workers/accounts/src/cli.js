/**
 * Allowing a program such as `zed` to act for a person (shared/cli-requests.js).
 *
 * A stranger can send somebody a link to their own request. So the page asks
 * for more than the session, and tells people to compare the code first.
 */

import { askForToken, decide, fetchToken, findRequest, mayAllow, parseCode, POLL_SECONDS, REQUEST_SECONDS } from "../../shared/cli-requests.js";
import { newChallenge, passkeysOf, usePasskey } from "../../shared/passkeys.js";
import { orgName } from "../../shared/package-segment.js";
import { SCOPE_GROUPS } from "../../shared/token-scopes.js";
import { APP_CODE_FIELD, appCodeProblem } from "./app-code.js";
import { answerIn, askFor, passkeyForm, siteOf } from "./passkeys.js";
import { escape, hidden, page, problem } from "./pages.js";
import { PASSKEY_SCRIPT } from "./passkey-script.js";

const MAX_BYTES = 2048;

/** What it could do, under the heading of each kind: "Search and read" alone does not say where. */
const allowed = (scopes) =>
  SCOPE_GROUPS.map(([group, meaning]) => [group, scopes.filter((scope) => Object.hasOwn(meaning, scope)).map((scope) => `<li>${meaning[scope]}</li>`)])
    .filter(([, lines]) => lines.length > 0)
    .map(([group, lines]) => `<h3>${group}</h3><ul>${lines.join("")}</ul>`)
    .join("");

const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });

async function bodyOf(request) {
  if (!(Number(request.headers.get("content-length") ?? NaN) <= MAX_BYTES)) return null;
  return request.json().catch(() => null);
}

const addressOf = (request) => request.headers.get("cf-connecting-ip") ?? "";
const tooOften = async (env, key) => Boolean(env.READ_LIMIT) && !(await env.READ_LIMIT.limit({ key })).success;
const slowDown = () => json({ error: "slow_down", detail: "Try again in a minute." }, 429);

/** For a program, without a session. */
export async function start({ request, env }) {
  const address = addressOf(request);
  if (await tooOften(env, `cli:${address}`)) return slowDown();
  const { secret, code, error } = await askForToken(env.DB, await bodyOf(request), address);
  if (error) return json({ error: "invalid_request", detail: error }, 400);
  const site = `${env.PUBLIC_URL}/cli`;
  return json({
    device_code: secret,
    user_code: code,
    verification_uri: site,
    verification_uri_complete: `${site}?code=${code}`,
    expires_in: REQUEST_SECONDS,
    interval: POLL_SECONDS,
  });
}

export async function token({ request, env }) {
  // Several programs behind one address just wait a little longer.
  if (await tooOften(env, `cli-token:${addressOf(request)}`)) return slowDown();
  const result = await fetchToken(env.DB, (await bodyOf(request))?.device_code);
  return json(result, result.error ? 400 : 200);
}

const enterCode = (user, message) =>
  page(
    "Allow a program",
    `${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ""}
     <form method="get" action="/cli"><label>Code that the program shows <input class="code" name="code" required maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
       <button>Continue</button></form>`,
    { user, status: message ? 404 : 200 },
  );

const OVER = "No program is waiting with that code. It may be mistyped, or older than ten minutes. Start again in the program.";

async function confirmPage(env, user, asked, { message, status = 200 } = {}) {
  const passkeys = await passkeysOf(env.DB, user.id);
  const fields = { code: asked.code };
  const withPasskey = passkeys.length
    ? passkeyForm("/cli/allow", "Allow with my passkey", askFor(env, await newChallenge(env.DB, `cli:${asked.code}`, user.id), passkeys.map(({ id }) => id)), fields)
    : "";
  const withApp = `<form method="post" action="/cli/allow">${hidden({ request: asked.code })}${APP_CODE_FIELD}<button>Allow with a code</button></form>`;
  return page(
    "Allow this program?",
    `${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ""}
     <p>A program on some computer asks to act as <strong>${escape(user.login)}</strong>. Allow it only if you have just started it yourself and it shows this code:</p>
     <pre>${escape(asked.code)}</pre>
     <p>It calls itself <strong>${escape(asked.name)}</strong>. For ${asked.days} day${asked.days === 1 ? "" : "s"}, in
       ${asked.org === null ? "all your organizations" : `the organization <code>${escape(orgName(asked.org))}</code>`}, it could:</p>
     ${allowed(asked.scopes)}
     <p>You can take this back at any time under <a href="/tokens">Tokens</a>.</p>
     ${withPasskey}${withPasskey ? `<details><summary>Use my authenticator app instead</summary>${withApp}</details>` : withApp}
     <form method="post" action="/cli/refuse">${hidden({ request: asked.code })}<button>Refuse</button></form>`,
    { user, status, script: withPasskey ? PASSKEY_SCRIPT : null },
  );
}

export async function show({ env, url, user }) {
  const typed = url.searchParams.get("code");
  if (!user) {
    return page(
      "Sign in first",
      `<p>A program wants to act for your account. Sign in, and then enter the code that it shows${parseCode(typed) ? `: <strong>${parseCode(typed)}</strong>` : ""}.</p>
       <p class="buttons"><a class="button" href="/passkey?to=cli">Sign in with a passkey</a> <a class="button" href="/login?to=cli">Sign in with a service</a></p>`,
      { open: true },
    );
  }
  if (typed === null) return enterCode(user);
  const code = parseCode(typed);
  const asked = code && (await findRequest(env.DB, code));
  return asked ? confirmPage(env, user, asked) : enterCode(user, OVER);
}

export async function allow({ env, form, user }) {
  const answer = form && answerIn(form);
  // In the form for the app, "code" is the one from the app.
  const code = parseCode(answer ? form.get("code") : form?.get("request"));
  const asked = code && (await findRequest(env.DB, code));
  if (!asked) return enterCode(user, OVER);
  if (!(await mayAllow(env.DB, user.id, asked))) {
    return problem("You cannot allow this", `You do not belong to the organization ${orgName(asked.org)}.`, "/", user, 403);
  }
  if (answer) {
    if (!(await usePasskey(env.DB, `cli:${code}`, user.id, answer, siteOf(env)))) {
      return confirmPage(env, user, asked, { message: "Your passkey did not confirm it. Try again.", status: 400 });
    }
  } else {
    const refused = await appCodeProblem(env, user, form.get("code"));
    if (refused) return confirmPage(env, user, asked, { message: refused.reason, status: refused.status });
  }
  if (!(await decide(env.DB, user.id, code, true))) return enterCode(user, OVER);
  return page("Allowed", `<p><strong>${escape(asked.name)}</strong> gets its token now. You can close this page and go back to the program.</p><p><a href="/tokens">Your tokens</a></p>`, { user });
}

export async function refuse({ env, form, user }) {
  const code = parseCode(form?.get("request"));
  if (code) await decide(env.DB, user.id, code, false);
  return page("Refused", "<p>The program gets no access. If you did not start it yourself, somebody may have sent you its link. Nothing else is needed.</p>", { user });
}
