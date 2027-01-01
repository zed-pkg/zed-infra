/** Where a package can be had when our registry is down: the code hosts of its repository and its mirrors. */

const HOSTS = {
  "github.com": "github",
  "raw.githubusercontent.com": "github",
  "gitlab.com": "gitlab",
  "bitbucket.org": "bitbucket",
  "codeberg.org": "codeberg",
  "gitea.com": "gitea",
  "git.sr.ht": "sourcehut",
  "sourceforge.net": "sourceforge",
  "git.code.sf.net": "sourceforge",
  "huggingface.co": "huggingface",
};

/** Every host with a picture of its own, in the order in which they are shown. `git` is any other one. */
export const SOURCE_HOSTS = [...new Set(Object.values(HOSTS)), "git"];

function hostOf(url) {
  if (typeof url !== "string") return null;
  if (url.startsWith("git@github.com:")) return "github";
  return URL.canParse(url) ? (HOSTS[new URL(url).hostname] ?? "git") : null;
}

/** `["github", "gitlab"]` for a repository and the mirrors of a version. */
export function sourceHosts(repoUrl, mirrors = []) {
  const found = new Set([hostOf(repoUrl)]);
  for (const mirror of Array.isArray(mirrors) ? mirrors : []) {
    found.add(hostOf(mirror?.repository));
    // Such an address is often that of a CDN, which is no code host.
    for (const url of [mirror?.url, ...(mirror?.alternate_urls ?? [])]) {
      const host = hostOf(url);
      if (host !== "git") found.add(host);
    }
  }
  return SOURCE_HOSTS.filter((host) => found.has(host));
}
