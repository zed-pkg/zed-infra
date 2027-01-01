/** How to reach an org, and the page where an owner chooses what people outside it see. */

import { LINK_LIMITS, levelOf, LEVELS } from "../../shared/org-privacy.js";
import { orgName } from "../../shared/package-segment.js";
import { escape, hidden, page, table } from "./pages.js";

/** Chat and code hosts by name. Anything else shows its host name, so a link never passes for another service. */
const SERVICES = [
  [/^(?:www\.)?discord\.(?:gg|com)$/, "Discord"],
  [/\.slack\.com$/, "Slack"],
  [/^t\.me$/, "Telegram"],
  [/^matrix\.to$/, "Matrix"],
  [/\.zulipchat\.com$/, "Zulip"],
  [/^teams\.(?:microsoft|live)\.com$/, "Teams"],
  [/^(?:www\.)?github\.com$/, "GitHub"],
  [/^(?:www\.)?gitlab\.com$/, "GitLab"],
  [/^bsky\.app$/, "Bluesky"],
  [/^(?:www\.)?(?:x|twitter)\.com$/, "X"],
];

export function linkLabel(link) {
  const { hostname } = new URL(link);
  return SERVICES.find(([host]) => host.test(hostname))?.[1] ?? hostname;
}

const mailLink = (email) => `<a href="mailto:${escape(encodeURIComponent(email).replace("%40", "@"))}">${escape(email)}</a>`;
const siteLink = (link) => `<a rel="nofollow ugc noopener noreferrer" href="${escape(link)}">${escape(linkLabel(link))}</a>`;

/** What there is, as HTML, or an empty text. `contact` is from `contactIn`. */
export function contactLinks({ email, links, waits }, between = " · ") {
  if (waits) return '<a href="/login">Sign in</a> to see it';
  return [...(email ? [mailLink(email)] : []), ...links.map(siteLink)].join(between);
}

const LEVEL_TEXT = {
  public: ["Public", "Everything can be found, with the contact and the comments."],
  unlisted: ["Unlisted", "Nothing is found in a search. Whoever has the address of the page sees the packages, the contact and the comments."],
  semi_private: ["Semi-private", "The organization is found by its name, with the contact. Its packages are not, and have no comments."],
  private: ["Private", "The organization and its packages are found, without any contact or comments."],
  super_private: ["Super private", "Nothing is found, and the page of the organization looks like a name that does not exist."],
};
const levelName = (seen) => LEVEL_TEXT[levelOf(seen)]?.[0] ?? "Your own choice";

const BOXES = {
  find_org: "The organization, in search and in the list of organizations",
  find_packages: "Its packages, in search and in the list of packages",
  show_packages: "Its packages, on the page of the organization",
  show_email: "The contact email",
  show_links: "Discord, Slack and the other links",
  show_comments: "Questions and comments on its releases. Without this, nobody can write or read them",
};

/** For the members, on the page of their org. */
export function contactSection(org, { email, links }, seen, isOwner) {
  const missing = isOwner
    ? `<p class="notice">This organization has no contact email. <a href="/settings?org=${escape(org)}">Choose one</a></p>`
    : "<p>There is no contact email yet. An owner can choose one.</p>";
  return `<h2 id="contact">Contact and privacy</h2>${email ? "" : missing}
    ${email || links.length ? `<p>${contactLinks({ email, links })}</p>` : ""}
    <p>Level: <strong>${levelName(seen)}</strong>${isOwner ? ` · <a href="/settings?org=${escape(org)}">Change</a>` : ""}</p>`;
}

/** The choice of an address, or null for an account without one. The first is the main one. */
export function addressChoice(name, addresses, chosen = addresses[0]) {
  if (addresses.length === 0) return null;
  return `<select name="${name}" required>${addresses.map((one) => `<option${one === chosen ? " selected" : ""}>${escape(one)}</option>`).join("")}</select>`;
}

const ADD_ADDRESS = '<a href="/account#emails">Add another address to your account</a>';
export const NO_ADDRESS = `<p class="notice">An organization needs a contact email, and your account has no address yet. ${ADD_ADDRESS}.</p>`;

/** `settings` is from `settingsOf`, and `addresses` are those to choose from. */
export function settingsPage(user, org, { email, links, seen, signedIn }, addresses, recent) {
  const name = `<code>${escape(orgName(org))}</code>`;
  const back = `<p><a href="/orgs/${escape(org)}">Back to ${name}</a></p>`;
  const title = `Contact and privacy of ${orgName(org)}`;
  if (!recent) {
    return page(title, `<p>Changing this needs a sign-in from the last 10 minutes.</p><p><a class="button" href="/login?to=orgs">Sign in again</a></p>${back}`, { user });
  }
  const choice = addressChoice("email", addresses, email ?? undefined);
  if (!choice) return page(title, `${NO_ADDRESS}${back}`, { user });
  const inputs = Array.from({ length: LINK_LIMITS.count }, (_, index) =>
    `<input type="url" name="link" aria-label="Link ${index + 1}" size="40" maxlength="${LINK_LIMITS.length}" placeholder="${["https://discord.gg/…", "https://….slack.com/…"][index] ?? "https://…"}" value="${escape(links[index] ?? "")}">`,
  ).join("<br>");
  const box = (field, value, text, on) => `<label><input type="checkbox" name="${field}" value="${value}"${on ? " checked" : ""}> ${text}</label>`;
  const current = levelOf(seen);
  const levels = Object.keys(LEVELS).map((level) => {
    const [label, text] = LEVEL_TEXT[level];
    return `<tr><td><strong>${label}</strong></td><td>${text}</td><td>${level === current ? "Now" : `<button name="level" value="${level}">Use</button>`}</td></tr>`;
  });
  return page(
    title,
    `<form method="post" action="/settings">${hidden({ org })}
       <h2>Contact</h2>
       <label>Primary contact email ${choice}</label>
       <p class="note">One of the addresses of your account, because those are proved. ${ADD_ADDRESS}, such as one for your whole team.
         It is shown only while somebody in the organization has it.</p>
       <fieldset><legend>Discord, Slack, a website or others</legend>${inputs}</fieldset>
       <h2>What everybody can see</h2>
       ${Object.entries(BOXES).map(([one, text]) => box("seen", one, text, seen.includes(one))).join("")}
       <p><strong>Who sees the contact</strong></p>
       ${box("signed_in", "yes", "Only people who are signed in, which keeps it from programs that collect addresses", signedIn)}
       <p><button>Save</button></p>
       <h2>Or use a level</h2>
       <p>This saves the contact above, and ticks the boxes for you.</p>
       ${table(["Level", "What it does", ""], levels)}
     </form>
     <p class="note">This hides packages, and does not lock them. Whoever knows the full name of a package can still open its page and install it, and the
       registry's public list of changes names every version. Members always see everything here.</p>
     ${back}`,
    { user },
  );
}
