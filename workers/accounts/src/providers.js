/**
 * The services a person can sign in with, or show an account of.
 *
 * Each one is off until its client id (a variable) and secret are set.
 *
 * - `person(token)` says who signed in, for `signIn` in registry-db.js. Null
 *   when the service did not say. `email` is the main address, and `moreEmails`
 *   are all that the service has verified, where it can have several.
 * - `owned(token)` lists the accounts there that this person controls, as
 *   `{ subject, account }`. Only these can prove an org name. Null when the
 *   service did not say.
 * - `giveBack` ends our access. We read everything once, right after sign-in.
 */

import { askJson, basic, bearer } from "./ask.js";
import { asOurApp, isAccount } from "./github.js";

const MAX_PAGES = 3;
const MAX_GROUPS = 20;

const github = {
  name: "GitHub",
  id: "GITHUB",
  authorize: "https://github.com/login/oauth/authorize",
  token: "https://github.com/login/oauth/access_token",
  pkce: true,
  // The address decides which account a person gets.
  scope: "user:email",
  ownedScope: "read:org",

  async person(token) {
    const [profile, emails] = await Promise.all([
      askJson("https://api.github.com/user", bearer(token)),
      askJson("https://api.github.com/user/emails?per_page=100", bearer(token)),
    ]);
    // Without the list we could not know that this person has an account already.
    if (!isAccount(profile) || !Array.isArray(emails)) return null;
    const main = emails.find((email) => email?.primary === true && email.verified === true);
    return {
      provider: "github",
      subject: String(profile.id),
      login: profile.login,
      account: profile.login,
      ...address(main?.email, main !== undefined),
      // GitHub's own forwarding addresses say nothing about a person elsewhere.
      moreEmails: emails.filter((email) => email?.verified === true && !/@users\.noreply\.github\.com$/i.test(email.email)).map(({ email }) => email),
    };
  },

  async owned(token) {
    const profile = await askJson("https://api.github.com/user", bearer(token));
    if (!isAccount(profile)) return null;
    const accounts = [profile];
    const complete = await pages(100, async (number) => {
      const memberships = await askJson(
        `https://api.github.com/user/memberships/orgs?state=active&per_page=100&page=${number}`,
        bearer(token),
      );
      if (!Array.isArray(memberships)) return null;
      for (const { state, role, organization } of memberships) {
        // GitHub calls an owner "admin".
        if (state === "active" && role === "admin" && isAccount(organization)) accounts.push(organization);
      }
      return memberships.length;
    });
    return complete ? accounts.map(({ id, login }) => ({ subject: String(id), account: login })) : null;
  },

  // GitHub remembers what a person allowed and would put it in the token of
  // every later sign-in, so permission to read organizations ends here too.
  giveBack: (env, token, showing) =>
    askJson(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/${showing ? "grant" : "token"}`, {
      method: "DELETE",
      headers: asOurApp(env),
      body: JSON.stringify({ access_token: token }),
    }),
};

const gitlab = {
  name: "GitLab",
  id: "GITLAB",
  authorize: "https://gitlab.com/oauth/authorize",
  token: "https://gitlab.com/oauth/token",
  pkce: true,
  scope: "openid profile email",
  ownedScope: "openid profile",

  async person(token) {
    const claims = await gitlabClaims(token);
    return claims && {
      provider: "gitlab",
      subject: claims.sub,
      login: `${claims.nickname} (GitLab)`,
      account: claims.nickname,
      ...address(claims.email, claims.email_verified),
    };
  },

  async owned(token) {
    const claims = await gitlabClaims(token);
    if (!claims) return null;
    // Names of the groups that this person is a direct owner of. A name with a
    // `/` is a group inside another one.
    const names = claims["https://gitlab.org/claims/groups/owner"];
    const top = (Array.isArray(names) ? names : []).filter((name) => /^[\w-][\w.-]*$/.test(name)).slice(0, MAX_GROUPS);
    // GitLab gives no id with them. A group that is not public stays unknown.
    const groups = await Promise.all(top.map((name) => askJson(`https://gitlab.com/api/v4/groups/${name}?with_projects=false`)));
    return [
      { subject: claims.sub, account: claims.nickname },
      ...groups
        .filter((group, at) => Number.isSafeInteger(group?.id) && group.full_path?.toLowerCase() === top[at].toLowerCase())
        .map((group) => ({ subject: `group-${group.id}`, account: group.full_path })),
    ];
  },

  giveBack: (env, token) =>
    askJson("https://gitlab.com/oauth/revoke", {
      method: "POST",
      body: new URLSearchParams({ client_id: env.GITLAB_CLIENT_ID, client_secret: env.GITLAB_CLIENT_SECRET, token }),
    }),
};

async function gitlabClaims(token) {
  const claims = await askJson("https://gitlab.com/oauth/userinfo", bearer(token));
  return isSubject(claims?.sub) && typeof claims.nickname === "string" && claims.nickname !== "" ? claims : null;
}

/**
 * Google and Atlassian give no name that could prove an org. The access they
 * give lasts an hour and reads only the profile. We do not end it at Google,
 * because that would make people agree again at every sign-in.
 */
const google = {
  name: "Google",
  id: "GOOGLE",
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  pkce: true,
  scope: "openid email profile",
  more: { prompt: "select_account" },

  async person(token) {
    const claims = await askJson("https://openidconnect.googleapis.com/v1/userinfo", bearer(token));
    return isSubject(claims?.sub)
      ? { provider: "google", subject: claims.sub, login: shownName(claims.name, "Google"), ...address(claims.email, claims.email_verified) }
      : null;
  },
};

const atlassian = {
  name: "Atlassian",
  id: "ATLASSIAN",
  authorize: "https://auth.atlassian.com/authorize",
  token: "https://auth.atlassian.com/oauth/token",
  // Its documentation shows only a JSON body.
  jsonBody: true,
  scope: "read:me",
  more: { audience: "api.atlassian.com", prompt: "consent" },

  async person(token) {
    const profile = await askJson("https://api.atlassian.com/me", bearer(token));
    // Atlassian does not document whether it has verified the address. Unless
    // it says so, the address joins no accounts.
    return isSubject(profile?.account_id)
      ? { provider: "atlassian", subject: profile.account_id, login: shownName(profile.name, "Atlassian"), ...address(profile.email, profile.email_verified) }
      : null;
  },
};

/** Atlassian's code host. Its app has its own permissions there, and the scope here can only ask for some of them. */
const bitbucket = {
  name: "Bitbucket",
  id: "BITBUCKET",
  authorize: "https://bitbucket.org/site/oauth2/authorize",
  token: "https://bitbucket.org/site/oauth2/access_token",
  basicAuth: true,
  scope: "account email",
  ownedScope: "account",

  async person(token) {
    const [profile, emails] = await Promise.all([
      askJson("https://api.bitbucket.org/2.0/user", bearer(token)),
      askJson("https://api.bitbucket.org/2.0/user/emails?pagelen=100", bearer(token)),
    ]);
    // Without the list we could not know that this person has an account already.
    const subject = String(profile?.uuid ?? "").replace(/[{}]/g, "");
    if (!isSubject(subject) || !Array.isArray(emails?.values)) return null;
    const main = emails.values.find((email) => email?.is_primary === true && email.is_confirmed === true);
    return {
      provider: "bitbucket",
      subject,
      login: shownName(profile.display_name, "Bitbucket"),
      ...address(main?.email, main !== undefined),
      moreEmails: emails.values.filter((email) => email?.is_confirmed === true).map(({ email }) => email),
    };
  },

  async owned(token) {
    const accounts = [];
    const complete = await pages(100, async (number) => {
      const found = await askJson(`https://api.bitbucket.org/2.0/user/workspaces?pagelen=100&page=${number}`, bearer(token));
      if (!Array.isArray(found?.values)) return null;
      for (const { administrator, workspace } of found.values) {
        if (administrator === true && typeof workspace?.slug === "string" && typeof workspace.uuid === "string") {
          accounts.push({ subject: workspace.uuid.replace(/[{}]/g, ""), account: workspace.slug });
        }
      }
      return found.values.length;
    });
    return complete ? accounts : null;
  },
};

const huggingface = {
  name: "Hugging Face",
  id: "HUGGINGFACE",
  authorize: "https://huggingface.co/oauth/authorize",
  token: "https://huggingface.co/oauth/token",
  pkce: true,
  scope: "openid profile email",

  async person(token) {
    const claims = await askJson("https://huggingface.co/oauth/userinfo", bearer(token));
    return isSubject(claims?.sub)
      ? { provider: "huggingface", subject: claims.sub, login: shownName(claims.preferred_username, "Hugging Face"), ...address(claims.email, claims.email_verified) }
      : null;
  },

  giveBack: (env, token) =>
    askJson("https://huggingface.co/oauth/revoke", {
      method: "POST",
      body: new URLSearchParams({ client_id: env.HUGGINGFACE_CLIENT_ID, client_secret: env.HUGGINGFACE_CLIENT_SECRET, token }),
    }),
};

const PROVIDERS = { github, gitlab, bitbucket, atlassian, google, huggingface };
export const providerName = (key) => PROVIDERS[key]?.name ?? key;

const isReady = (env, { id }) => Boolean(env[`${id}_CLIENT_ID`] && env[`${id}_CLIENT_SECRET`]);

/** The provider of this name if it is set up and can do `what`: "person" or "owned". */
export function providerFor(env, key, what) {
  const provider = Object.hasOwn(PROVIDERS, key) ? PROVIDERS[key] : null;
  return provider?.[what] && isReady(env, provider) ? provider : null;
}

/** Those that are set up and can do `what`, as `{ key, name }`. */
export const providersFor = (env, what) =>
  Object.keys(PROVIDERS).filter((key) => providerFor(env, key, what)).map((key) => ({ key, name: PROVIDERS[key].name }));

/** Where the person goes to agree. `challenge` belongs to the verifier that `accessToken` sends. */
export function authorizeUrl(env, provider, { state, challenge, showing }) {
  const target = new URL(provider.authorize);
  target.search = new URLSearchParams({
    response_type: "code",
    client_id: env[`${provider.id}_CLIENT_ID`],
    redirect_uri: env.CALLBACK_URL,
    state,
    scope: showing ? provider.ownedScope : provider.scope,
    ...(provider.pkce && { code_challenge: challenge, code_challenge_method: "S256" }),
    ...provider.more,
  }).toString();
  return target.href;
}

export async function accessToken(env, provider, code, verifier) {
  const [id, secret] = [env[`${provider.id}_CLIENT_ID`], env[`${provider.id}_CLIENT_SECRET`]];
  const fields = {
    grant_type: "authorization_code",
    code,
    redirect_uri: env.CALLBACK_URL,
    ...(!provider.basicAuth && { client_id: id, client_secret: secret }),
    ...(provider.pkce && { code_verifier: verifier }),
  };
  const answer = await askJson(provider.token, {
    method: "POST",
    headers: {
      ...(provider.basicAuth && { authorization: basic(id, secret) }),
      ...(provider.jsonBody && { "content-type": "application/json" }),
    },
    body: provider.jsonBody ? JSON.stringify(fields) : new URLSearchParams(fields),
  });
  return typeof answer?.access_token === "string" ? answer.access_token : null;
}

const isSubject = (value) => typeof value === "string" && /^[\w:.-]{1,255}$/.test(value);

/** Google sends this as a boolean or as text. */
const address = (email, verified) =>
  typeof email === "string" && email.includes("@")
    ? { email, emailVerified: verified === true || verified === "true" }
    : { email: null, emailVerified: false };

/** People choose these names freely, so the provider goes with them: "ana" alone is GitHub's ana. */
function shownName(name, provider) {
  const clean = String(name ?? "").replace(/\p{C}/gu, "").trim().slice(0, 64);
  return `${clean || "Somebody"} (${provider})`;
}

/** Calls `read` for each page until one is not full. False when a page is missing (null). */
async function pages(size, read) {
  for (let number = 1; number <= MAX_PAGES; number += 1) {
    const count = await read(number);
    if (count === null) return false;
    if (count < size) break;
  }
  return true;
}
