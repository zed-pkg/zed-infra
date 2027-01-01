/** The pages for the keys an org signs its packages with. */

import { orgName } from "../../shared/package-segment.js";
import { day, escape, hidden, page, table } from "./pages.js";

const STATES = { active: "signs new versions", retired: "only checks older versions", revoked: "reported as stolen, counts for nothing" };
const when = ({ enrolled_at: at }) => day(Date.parse(at) / 1000);
const keyCells = (key) =>
  `<td><code>${escape(key.key_id)}</code></td><td><code>${escape(key.public_key_multibase)}</code></td><td>${STATES[key.state]}</td><td>${when(key)}</td>`;
const HEADS = ["Name", "Public key", "State", "Added"];

/** For the page of an org, which anybody may read. Empty when it never had a key. */
export function keysSection(keys) {
  if (keys.length === 0) return "";
  const signs = keys.some(({ state }) => state === "active");
  return `<h2>Signing keys</h2>
    <p>${signs
      ? "Every new version is signed with one of these keys, and this registry refuses one that is not. <code>zed</code> checks it again at every installation."
      : "Versions from before were signed with these keys. New ones are not signed."}</p>
    ${table(HEADS, keys.map((key) => `<tr>${keyCells(key)}</tr>`))}`;
}

const button = (fields, label) => `<form method="post" action="/keys/end">${hidden(fields)}<button>${label}</button></form>`;

export function keysPage(user, org, keys, recent) {
  const rows = keys.map((key) => {
    const end = (state, label) => button({ org, key_id: key.key_id, state }, label);
    const actions = recent ? `${key.state === "active" ? end("retired", "Retire") : ""}${key.state === "revoked" ? "" : end("revoked", "It was stolen")}` : "";
    return `<tr>${keyCells(key)}<td>${actions}</td></tr>`;
  });
  const name = escape(orgName(org));
  return page(
    `Signing keys of ${orgName(org)}`,
    `<p>With a signing key, everybody can check that a package comes from you and was not changed, also by us.
       ${keys.some(({ state }) => state === "active")
      ? `Nobody can publish to <code>${name}</code> without one of the active keys, even with a token or on this website.`
      : `As long as <code>${name}</code> has no active key, packages are published without a signature.`}</p>
     ${rows.length ? table([...HEADS, ""], rows) : "<p>None yet.</p>"}
     ${rows.length ? `<ul><li><strong>Retire</strong> a key that you no longer use. Versions signed with it stay good.
         ${keys.filter(({ state }) => state === "active").length === 1 ? "This is the last active key, so new versions are then published without a signature." : ""}</li>
       <li><strong>It was stolen</strong>: nothing signed with it counts any more, and <code>zed</code> refuses to add those versions to a project.
         Add a new key first, then publish new versions with it.</li></ul><p>Neither can be undone.</p>` : ""}
     <h2>Add a key</h2>
     ${recent
      ? `<ol><li>On your computer: <code>zed key generate --org ${escape(org)} --key-id my-laptop</code></li>
           <li>Enter the name and the public key that it shows. The private key stays on your computer. Keep a copy in a safe place.</li></ol>
         <form method="post" action="/keys">${hidden({ org })}
           <label>Name <input name="key_id" required maxlength="64" autocomplete="off" placeholder="my-laptop"></label>
           <label>Public key <input name="public_key" required maxlength="65" size="50" autocomplete="off" placeholder="z4j4CKhxv1K5..."></label>
           <button>Add this key</button></form>
         <p class="note">Enter only a key that you made yourself. Somebody who sends you one wants to publish in your name.</p>`
      : `<p>Changing keys needs a sign-in from the last 10 minutes.</p><p><a class="button" href="/login?to=orgs">Sign in again</a></p>`}
     <p><a href="/orgs/${escape(org)}">Back to <code>${name}</code></a></p>`,
    { user },
  );
}
