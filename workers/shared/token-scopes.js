/**
 * What a token may do. It never does more than its person: each permission
 * also takes the role that the person has in the org at that moment
 * (shared/org-members.js).
 */

/** For the page that makes tokens, and for the one that allows a program. In the order that they are shown and kept. */
export const SCOPE_GROUPS = [
  ["Packages", {
    "packages:create": "Create new packages",
    "packages:publish": "Publish new versions",
    "packages:modify": "Withdraw and restore versions",
    "packages:admin": "Move packages to another name",
  }],
  ["Organizations", {
    "orgs:create": "Claim new organizations",
    "orgs:modify": "Invite and remove members",
    "orgs:admin": "Invite and remove members and admins, and change roles",
  }],
  ["MCP server, for AI tools", {
    "mcp:read": "Search and read",
    "mcp:write": "Search, read, and make the changes allowed above",
  }],
];

export const SCOPE_MEANING = Object.fromEntries(SCOPE_GROUPS.flatMap(([, scopes]) => Object.entries(scopes)));
export const TOKEN_SCOPES = Object.keys(SCOPE_MEANING);

/** Who belongs to an org and where a package lives: a page on the website asks for a new sign-in before these, so a token with them takes one too. */
export const POWERFUL_SCOPES = ["packages:admin", "orgs:modify", "orgs:admin"];

/** From before there were nine. Tokens with these names still exist, and programs may still ask for them. */
const OLDER = {
  upload: ["packages:create", "packages:publish"],
  yank: ["packages:modify"],
  claim: ["orgs:create"],
  read: ["mcp:read"],
};

/** The permissions behind the names that a token was stored with. */
export const scopesOf = (stored) => {
  const held = new Set(stored.split(" ").flatMap((name) => OLDER[name] ?? [name]));
  return TOKEN_SCOPES.filter((scope) => held.has(scope));
};

/** What somebody asks for, in our order, or null unless it is a list of different permissions that exist. */
export function chosenScopes(asked) {
  if (!Array.isArray(asked) || asked.length === 0 || new Set(asked).size !== asked.length) return null;
  const known = asked.every((name) => typeof name === "string" && (Object.hasOwn(SCOPE_MEANING, name) || Object.hasOwn(OLDER, name)));
  return known ? scopesOf(asked.join(" ")) : null;
}
