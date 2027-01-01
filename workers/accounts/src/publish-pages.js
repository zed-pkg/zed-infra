/** The form for publishing without the command line. */

import { NEW_PACKAGE_LIMITS, VERSION_LIMITS } from "../../shared/registry-db.js";
import { orgName } from "../../shared/package-segment.js";
import { CONTROL_FILE } from "../../shared/repo-control.js";
import { CREATE_ORG, escape, hidden, page } from "./pages.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

const field = (label, name, attributes = "", note = "") =>
  `<label>${label} <input name="${name}" autocomplete="off" ${attributes}></label>${note && `<p class="note">${note}</p>`}`;
const most = (limits, ...windows) => limits.map(([count], n) => `${count} ${windows[n]}`).join(", ").replace(/, ([^,]*)$/, " and $1");
const repository = (more = "") => field("Repository", "repository", `placeholder="https://github.com/acme/http" maxlength="2048" size="40" ${more}`);
const tag = (note) => field("Git tag", "tag", 'placeholder="v1.0.0" maxlength="255" required', note);

/** What each source asks for, besides the package's name and version. */
export const SOURCES = {
  file: {
    title: "A file",
    fields: `<label>Archive (.zip or .tar.gz, up to 10 MB) <input type="file" name="file" accept=".zip,.gz,.tgz" required></label>
      ${repository()}${tag("The tag that this file was made from. We keep it as your word, and do not compare the two.")}
      ${field("SHA-256 of the file, if you have it", "sha256", 'maxlength="64" size="64"', "If you fill this in, we refuse a file that arrived differently.")}`,
  },
  tag: {
    title: "A Git tag",
    fields: `${repository("required")}${tag(
      "For a public repository on GitHub or GitLab. We fetch the code of this tag ourselves and record its commit. As with <code>zed publish</code>, tests, build folders and CI files are left out.",
    )}
      ${field("Expected commit (optional)", "expected_commit", 'maxlength="64" size="48" pattern="[0-9a-fA-F]{40}([0-9a-fA-F]{24})?"', "Paste the full commit ID to reject a tag that has moved.")}`,
  },
  url: {
    title: "An address",
    fields: `${field("Address of the archive", "url", 'type="url" placeholder="https://cdn.example.com/http-1.0.0.tar.gz" maxlength="2048" size="40" required')}
      ${field("SHA-256 of the file", "sha256", 'pattern="[0-9a-fA-F]{64}" maxlength="64" size="64" required', "So that we publish the file you mean, even if somebody has changed what is at that address.")}
      ${repository()}${tag("The tag that this file was made from. We keep it as your word, and do not compare the two.")}`,
  },
};

export function publishPage(user, orgs, from, chosen) {
  if (orgs.length === 0) {
    return page("Publish a package", '<p>Every package belongs to an organization. <a href="/orgs">Claim an org</a>.</p>', { user });
  }
  const org = orgs.some((one) => one.org === chosen) ? chosen : orgs[0].org;
  const tabs = Object.entries(SOURCES).map(([key, { title }]) =>
    key === from ? `<strong>${title}</strong>` : `<a href="/publish?from=${key}&amp;org=${escape(org)}">${title}</a>`,
  );
  return page(
    "Publish a package",
    `<p>${CREATE_ORG}</p>
     <p>From: ${tabs.join(" · ")}</p>
     <form method="post" action="/publish" enctype="multipart/form-data">${hidden({ from })}
       ${SOURCES[from].fields}
       <h2>Package</h2>
       <p class="note">Leave empty what the archive's <code>.zpkg.toml</code> says already.</p>
       <label>Organization <select name="org">${orgs
         .map((one) => `<option value="${escape(one.org)}"${one.org === org ? " selected" : ""}>${escape(orgName(one.org))}</option>`)
         .join("")}</select></label>
       ${field("Project", "project", 'placeholder="net" maxlength="64"')}
       ${field("Name", "name", 'placeholder="http" maxlength="64"')}
       ${field("Version", "version", 'placeholder="1.0.0" maxlength="128"')}
       ${field("Description", "description", 'maxlength="500" size="40"')}
       <button>Publish</button></form>
     <h2>What we check</h2>
     <ul><li>The code is yours to publish: the repository has the file <code>${escape(CONTROL_FILE)}</code> with the line
         shown on the page of <a href="/orgs/${escape(org)}"><code>${escape(orgName(org))}</code></a>.</li>
       <li>We compute the SHA-256 of what we publish, and every installation checks it. You need not do anything for this.</li>
       <li>A signature needs your private key, which must never go into a website. To sign, use <code>zed publish</code>.</li>
       <li>If everything in the archive is in one folder, we take the contents of that folder.</li></ul>
     <p class="note">One account may publish ${most(VERSION_LIMITS, "versions an hour", "a week")}. Of these,
       ${most(NEW_PACKAGE_LIMITS, "in 20 minutes", "a day", "a week")} may be the first version of a new package.</p>
     <p class="note">A version cannot be changed afterwards, only withdrawn. Copies of every file are kept on GitHub as well, in case our
       own servers are down.</p>`,
    { user },
  );
}
