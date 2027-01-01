/**
 * Whether the publisher controls the repository a manifest names.
 *
 * The proof is a line with the org's own id, in the repository or, on GitHub,
 * in its owner's `.github` repository. `zed-api-server.rs` has the same rule
 * for GitHub.
 *
 * Names on GitHub and GitLab can change hands, and an old name may lead to
 * somebody else's repository. So a redirected name is refused, and the
 * `.github` repository counts only if the same account, by its permanent id,
 * owns both.
 */

export const CONTROL_FILE = ".well-known/zpkg-verify.txt";
const MAX_CONTROL_FILE_BYTES = 64 * 1024;
const API = "https://api.github.com";
const GITHUB = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

const GITLAB_API = "https://gitlab.com/api/v4";
/** A project can be in groups within groups. A part of its own, `-`, leads to GitLab's other pages. */
const GITLAB = /^https:\/\/gitlab\.com\/((?:\w[\w.-]*\/)+\w[\w.-]*?)(?:\.git)?\/?$/;

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
const MAX_URL_LENGTH = 2048;

/**
 * An address we are willing to keep and show: `https` with a public host name
 * and no user name or port, or GitHub's `git@github.com:owner/repo`. Other
 * programs turn these into links, so a script or a local address must not
 * get in.
 */
export function isPublicUrl(value) {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH || /[^\x21-\x7e]|[<>"'`\\]/.test(value)) return false;
  if (value.startsWith("git@")) return GITHUB.test(value);
  if (!value.startsWith("https://") || !URL.canParse(value)) return false;
  const { hostname, username, password, port } = new URL(value);
  return HOST.test(hostname) && !/\.(?:localhost|local|internal)$/.test(hostname)
    && username === "" && password === "" && port === "";
}

export const controlLine = (orgId) => `zpkg-verify=${orgId}`;

/**
 * `{ check, repoId }`. `check` is "proven", "unproven", "unreadable", or
 * "unchecked_host" for a host we cannot check. `repoId` is the host's
 * permanent id of a proven repository, otherwise null.
 */
export async function repoControl(repoUrl, orgId, { credentials = null, get = fetch } = {}) {
  if (!isPublicUrl(repoUrl)) return { check: "unreadable", repoId: null };
  if (namesGitlab(repoUrl)) return gitlabControl(repoUrl, orgId, get);
  const match = GITHUB.exec(repoUrl);
  if (!match || /^\.+$/.test(match[1]) || /^\.+$/.test(match[2])) {
    return { check: namesGithub(repoUrl) ? "unreadable" : "unchecked_host", repoId: null };
  }
  const [, owner, repo] = match;
  const read = (path, accept) => githubGet(path, accept, credentials, get);
  const refused = (check) => ({ check, repoId: null });

  const found = await repository(owner, repo, read);
  if (found === "missing") return refused("unproven");
  if (found === "renamed") return refused("unreadable");
  const proven = { check: "proven", repoId: found.id };
  if (await namesOrg(owner, repo, orgId, read)) return proven;
  if (repo === ".github") return refused("unproven");
  const shared = await repository(owner, ".github", read);
  if (shared.ownerId !== found.ownerId) return refused("unproven");
  return (await namesOrg(owner, ".github", orgId, read)) ? proven : refused("unproven");
}

async function gitlabControl(repoUrl, orgId, get) {
  const refused = (check) => ({ check, repoId: null });
  const path = GITLAB.exec(repoUrl)?.[1];
  if (!path) return refused("unreadable");
  const project = `/projects/${encodeURIComponent(path)}`;
  const found = await ask(get, `${GITLAB_API}${project}`);
  if (found.status !== 200) {
    await found.body?.cancel();
    return refused(found.status === 404 ? "unproven" : "unreadable");
  }
  const { id, path_with_namespace: name } = await found.json();
  if (!Number.isSafeInteger(id)) throw new Error("GitLab answered without a project id");
  if (name?.toLowerCase() !== path.toLowerCase()) return refused("unreadable");
  const file = await ask(get, `${GITLAB_API}/projects/${id}/repository/files/${encodeURIComponent(CONTROL_FILE)}/raw?ref=HEAD`);
  return (await hasLine(file, orgId)) ? { check: "proven", repoId: id } : refused("unproven");
}

const namesGitlab = (repoUrl) => /^https:\/\/(?:www\.)?gitlab\.com(?:\/|$)/i.test(repoUrl);

/**
 * The commit that a tag of a public repository names now, and where its code
 * can be fetched: `{ commit, archive }`. Null when there is no such tag, and
 * undefined for a host where we cannot look.
 */
export async function resolveTag(repoUrl, tag, { credentials = null, get = fetch } = {}) {
  if (!isPublicUrl(repoUrl)) return undefined;
  const gitlab = GITLAB.exec(repoUrl)?.[1];
  const [, owner, repo] = GITHUB.exec(repoUrl) ?? [];
  if (!gitlab && (!owner || /^\.+$/.test(owner) || /^\.+$/.test(repo))) return undefined;
  if (typeof tag !== "string" || tag.includes("..") || tag.endsWith(".") ||
      tag.split("/").some(part => part.startsWith(".") || part.endsWith(".lock"))) return null;
  if (!/^[\w.+@/-]{1,255}$/.test(tag) || tag.split("/").some((part) => /^\.*$/.test(part))) return null;
  const response = gitlab
    ? await ask(get, `${GITLAB_API}/projects/${encodeURIComponent(gitlab)}/repository/tags/${encodeURIComponent(tag)}`)
    : await githubGet(`/repos/${owner}/${repo}/commits/tags/${encodeURIComponent(tag)}`, "application/vnd.github.sha", credentials, get);
  if (response.status !== 200) {
    await response.body?.cancel();
    return null;
  }
  const commit = gitlab ? (await response.json()).commit?.id : (await response.text()).trim();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) throw new Error("no commit in the answer about a tag");
  return {
    commit,
    archive: gitlab
      ? `https://gitlab.com/${gitlab}/-/archive/${commit}/${gitlab.split("/").at(-1)}-${commit}.tar.gz`
      : `https://codeload.github.com/${owner}/${repo}/tar.gz/${commit}`,
  };
}

/** An address written so that it could mean GitHub without looking like it. */
function namesGithub(repoUrl) {
  const authority = repoUrl.split("://").at(-1).split("/")[0];
  return authority.includes("%") || repoUrl.toLowerCase().includes("github.com");
}

/** `{ id, ownerId }`, "missing", or "renamed" when GitHub sends the name elsewhere. */
async function repository(owner, repo, read) {
  const response = await read(`/repos/${owner}/${repo}`, "application/vnd.github+json");
  if (response.status !== 200) {
    await response.body?.cancel();
    return response.status === 404 ? "missing" : "renamed";
  }
  const { id, owner: account } = await response.json();
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(account?.id)) {
    throw new Error("GitHub answered without a repository id");
  }
  return { id, ownerId: account.id };
}

async function namesOrg(owner, repo, orgId, read) {
  return hasLine(await read(`/repos/${owner}/${repo}/contents/${CONTROL_FILE}`, "application/vnd.github.raw+json"), orgId);
}

async function hasLine(response, orgId) {
  if (response.status !== 200) {
    await response.body?.cancel();
    return false;
  }
  const text = await response.text();
  return text.length <= MAX_CONTROL_FILE_BYTES
    && text.split("\n").some((line) => line.trim() === controlLine(orgId));
}

/**
 * Asks as our OAuth app when it is configured. That shows only public data,
 * and has a quota of its own instead of the one for everybody on Cloudflare.
 */
async function githubGet(path, accept, credentials, get) {
  const headers = { accept, "user-agent": "zpkg-registry" };
  if (credentials) headers.authorization = `Basic ${btoa(`${credentials.id}:${credentials.secret}`)}`;
  return ask(get, `${API}${path}`, headers);
}

/** A used-up quota or a failure is an error, so that it never counts as an answer. */
async function ask(get, url, headers = { "user-agent": "zpkg-registry" }) {
  const response = await get(url, { headers, redirect: "manual", signal: AbortSignal.timeout(5000) });
  if ([401, 403, 429].includes(response.status) || response.status >= 500) {
    await response.body?.cancel();
    throw new Error(`${new URL(url).hostname} answered ${response.status}`);
  }
  return response;
}
