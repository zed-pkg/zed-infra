/** The pages for codes that give a reserved name to its owner (shared/org-codes.js). */

import { cancelCode, CODE_SECONDS, isOperator, issueCode, openCodes, useCode } from "../../shared/org-codes.js";
import { isLevel, orgName } from "../../shared/package-segment.js";
import { day, escape, hidden, page, problem, redirect, table } from "./pages.js";

const DAYS = CODE_SECONDS / 86400;

/** Runs `handler` for an operator. Everybody else learns nothing about this page. */
const forOperators = (handler) => async (context) =>
  (await isOperator(context.env.DB, context.user.id, context.env.OPERATORS))
    ? handler(context)
    : problem("Not found", "There is nothing here.", "/", context.user, 404);

const signInAgain = (user) =>
  problem("Sign in again first", "To make a code you must have signed in within the last 10 minutes. Sign out, sign in and try again.", "/codes", user, 403);

export const list = forOperators(async ({ env, user }) => {
  const rows = (await openCodes(env.DB)).map(
    (row) => `<tr><td><code>${escape(orgName(row.org))}</code></td><td>${day(row.issued_at)}</td><td>${day(row.expires_at)}</td>
      <td><form method="post" action="/codes/cancel">${hidden({ org: row.org })}<button>Cancel</button></form></td></tr>`,
  );
  return page(
    "Give a name to its owner",
    `<p>Make a code only after you have checked that the person speaks for the company, for example because they wrote from an address at
       its own domain. Send it only to that address, because anybody can fake the sender of an email. Whoever enters the code gets the name.</p>
     <form method="post" action="/codes"><label>Organization <input name="org" required maxlength="64" placeholder="acme" autocomplete="off"></label>
       <button>Make a code</button></form>
     <p class="note">It works once and for ${DAYS} days. A new code for the same name replaces the earlier one.</p>
     <h2>Codes that still work</h2>${rows.length ? table(["Organization", "Made", "Ends", ""], rows) : "<p>None.</p>"}`,
    { user },
  );
});

export const issue = forOperators(async ({ env, form, user, recent }) => {
  if (!(await recent())) return signInAgain(user);
  const org = String(form?.get("org") ?? "").trim().replace(/^@/, "");
  const result = await issueCode(env.DB, user.id, org);
  if (result.error) {
    const reason = result.error === "org_taken"
      ? "Somebody has this name already, or one that differs only in - and _."
      : "That is not a name that can publish here.";
    return problem("No code was made", reason, "/codes", user);
  }
  return page(
    `Code for @${org}`,
    `<pre>${escape(result.code)}</pre>
     <p>Copy it now, because it is not shown again. It works until ${day(result.expiresAt)}. The owner signs in at ${escape(env.PUBLIC_URL)}
       and enters it under "Your organizations".</p><p><a href="/codes">Go back</a></p>`,
    { user },
  );
});

export const cancel = forOperators(async ({ env, form }) => {
  const org = form?.get("org");
  if (isLevel(org)) await cancelCode(env.DB, org);
  return redirect("/codes");
});

/** For everybody who has been sent a code. */
export async function use({ env, form, user }) {
  const given = await useCode(env.DB, user.id, form?.get("code"));
  return given
    ? redirect(`/orgs/${encodeURIComponent(given.org)}`)
    : problem("This code does not work", `It may be mistyped, used already, replaced by a newer one, or older than ${DAYS} days. Ask for a new one.`, "/orgs", user);
}
