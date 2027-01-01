/** Adding and ending the signing keys of an org, on app.zpkg.net. The rules are in shared/org-keys.js. */

import { addKey, endKey, orgKeys } from "../../shared/org-keys.js";
import { isOrg } from "../../shared/package-segment.js";
import { memberRole } from "../../shared/registry-db.js";
import { keysPage } from "./key-pages.js";
import { problem, redirect } from "./pages.js";

const REFUSALS = {
  not_an_owner: "Only an owner of the organization can do this.",
  invalid_key_id: "A name has up to 64 letters, digits, dots, hyphens and underscores, and starts with a letter or digit.",
  invalid_key: "This is not a public key. Copy the line that zed key show prints. It starts with a z.",
  key_exists: "This organization has a key with that name, or had this key before. Make a new one with another name.",
  too_many_keys: "This organization has as many keys as it may.",
  no_such_key: "There is no such key, or it has ended already.",
};
const home = (org) => `/keys?org=${encodeURIComponent(org)}`;
const refused = (user, error, back, status = 409) => problem("Nothing was changed", REFUSALS[error], back, user, status);

export async function show({ env, url, user, recent }) {
  const org = url.searchParams.get("org");
  if (!isOrg(org) || (await memberRole(env.DB, user.id, org)) !== "owner") return refused(user, "not_an_owner", "/orgs", 403);
  return keysPage(user, org, await orgKeys(env.DB, org), await recent());
}

export async function add({ env, form, user, recent }) {
  const org = form?.get("org");
  if (!isOrg(org)) return refused(user, "not_an_owner", "/orgs", 403);
  if (!(await recent())) return signInAgain(user);
  const [keyId, publicKey] = ["key_id", "public_key"].map((name) => (form.get(name) ?? "").trim());
  const { error } = await addKey(env.DB, user.id, org, keyId, publicKey);
  return error ? refused(user, error, home(org), error === "not_an_owner" ? 403 : 409) : redirect(home(org));
}

export async function end({ env, form, user, recent }) {
  const [org, keyId, state] = ["org", "key_id", "state"].map((name) => form?.get(name) ?? "");
  if (!isOrg(org) || !["retired", "revoked"].includes(state)) return refused(user, "no_such_key", "/orgs", 404);
  if (!(await recent())) return signInAgain(user);
  return (await endKey(env.DB, user.id, org, keyId, state)) ? redirect(home(org)) : refused(user, "no_such_key", home(org), 404);
}

const signInAgain = (user) => problem("Sign in again first", "Changing keys needs a sign-in from the last 10 minutes.", "/login?to=orgs", user, 403);
