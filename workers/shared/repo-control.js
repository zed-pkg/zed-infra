/**
 * Whether the publisher controls the repository a manifest names.
 *
 * The same rule and the same file as `zed-api-server.rs`: a line with the
 * org's own id, in the repository or in its owner's `.github` repository.
 * Read from GitHub's public pages, because the API's anonymous quota is shared
 * by everyone on Cloudflare's addresses.
 *
 * Names on GitHub can change hands, and an old name may lead to somebody
 * else's repository. A name counts only if its page answers without a
 * redirect, so both repositories belong to the account that has the name now.
 */

export const CONTROL_FILE = ".well-known/zpkg-verify.txt";
const MAX_CONTROL_FILE_BYTES = 64 * 1024;
const GITHUB = /^(?:https?:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

export const controlLine = (orgId) => `zpkg-verify=${orgId}`;

/** "proven", "unproven", "unreadable", or "skipped" for a host we cannot check. */
export async function repoControl(repoUrl, orgId, get = fetch) {
  const match = GITHUB.exec(repoUrl);
  if (!match || /^\.+$/.test(match[1]) || /^\.+$/.test(match[2])) {
    return namesGithub(repoUrl) ? "unreadable" : "skipped";
  }
  const [, owner, repo] = match;
  for (const candidate of [repo, ".github"]) {
    const status = await pageStatus(owner, candidate, get);
    if (candidate === repo && status !== 200) return status === 404 ? "unproven" : "unreadable";
    if (status !== 200) continue;
    const text = await controlFile(owner, candidate, get);
    if (text?.split("\n").some((line) => line.trim() === controlLine(orgId))) return "proven";
  }
  return "unproven";
}

/** An address written so that it could mean GitHub without looking like it. */
function namesGithub(repoUrl) {
  const authority = repoUrl.split("://").at(-1).split("/")[0];
  return authority.includes("%") || repoUrl.toLowerCase().includes("github.com");
}

async function pageStatus(owner, repo, get) {
  const response = await get(`https://github.com/${owner}/${repo}`, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  refuseFailure(response);
  return response.status;
}

function refuseFailure(response) {
  if (response.status === 429 || response.status >= 500) throw new Error(`GitHub answered ${response.status}`);
}

async function controlFile(owner, repo, get) {
  const response = await get(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${CONTROL_FILE}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 200) {
    const text = await response.text();
    return text.length > MAX_CONTROL_FILE_BYTES ? null : text;
  }
  await response.body?.cancel();
  refuseFailure(response);
  return null;
}
