/** The contact of an org and what people outside it see, on app.zpkg.net. The rules are in shared/org-privacy.js. */

import { addressesOf, primaryEmail } from "../../shared/account-emails.js";
import { LEVELS, LINK_LIMITS, saveSettings, SEEN, settingsOf } from "../../shared/org-privacy.js";
import { isOrg } from "../../shared/package-segment.js";
import { identitiesOf } from "../../shared/registry-db.js";
import { settingsPage } from "./contact-pages.js";
import { problem, redirect } from "./pages.js";

const REFUSALS = {
  not_an_owner: [403, "Only an owner of the organization can do this."],
  no_contact_email: [422, "Choose one of the email addresses of your account as the contact."],
  invalid_links: [422, `There can be ${LINK_LIMITS.count} links of up to ${LINK_LIMITS.length} characters, and each starts with https://.`],
};
const home = (org) => `/settings?org=${encodeURIComponent(org)}`;
const refused = (user, error, back) => problem("Nothing was changed", REFUSALS[error][1], back, user, REFUSALS[error][0]);

/** The addresses that this person can name as a contact, the main one first. */
export async function addressesFor(db, userId) {
  const [identities, primary] = await Promise.all([identitiesOf(db, userId), primaryEmail(db, userId)]);
  return addressesOf(identities, primary).map(([email]) => email);
}

export async function show({ env, url, user, recent }) {
  const org = url.searchParams.get("org");
  const settings = isOrg(org) ? await settingsOf(env.DB, user.id, org) : null;
  if (!settings) return refused(user, "not_an_owner", "/orgs");
  const own = await addressesFor(env.DB, user.id);
  // Another owner may have chosen an address of theirs, which can stay.
  const addresses = settings.email && !own.includes(settings.email) ? [settings.email, ...own] : own;
  return settingsPage(user, org, settings, addresses, await recent());
}

export async function save({ env, form, user, recent }) {
  const org = form?.get("org");
  if (!isOrg(org)) return refused(user, "not_an_owner", "/orgs");
  // A stolen cookie must not be enough to send people to somebody else.
  if (!(await recent())) return problem("Sign in again first", "Changing this needs a sign-in from the last 10 minutes.", "/login?to=orgs", user, 403);
  const level = form.get("level");
  const error = await saveSettings(env.DB, user.id, org, {
    email: form.get("email"),
    links: form.getAll("link"),
    seen: Object.hasOwn(LEVELS, level ?? "") ? LEVELS[level] : SEEN.filter((one) => form.getAll("seen").includes(one)),
    signedIn: form.get("signed_in") === "yes",
  });
  return error ? refused(user, error, home(org)) : redirect(`/orgs/${encodeURIComponent(org)}#contact`);
}
