/**
 * How a package name appears in a URL path and an object key.
 *
 * The last two parts of a name are its project and its package, and everything
 * before them is the org:
 *
 * - `@acme.net.http` belongs to the org `acme`;
 * - `com.acme.net.http` belongs to the org `com.acme`, which only the owner of
 *   acme.com can claim.
 *
 * No domain starts with `@`, so the two kinds never meet, whatever endings
 * domains get. The path is `<org>/<project>.<name>`, the same split as the npm
 * name `@org/project.name`. Only such an org has dots, and every two-segment
 * route keeps its shape. The rules are those of `PackageName` in zed-interfaces.
 */

const LEVEL = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Older two-level packages, whose levels allow no underscore. */
const OLD_LEVEL = /^[a-z0-9][a-z0-9-]*$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** npm's limit. */
const MAX_NAME = 214;
/** Code hosts, whose accounts may get names of their own later. So these are nobody's domain here. */
const CODE_HOST = /^(?:com\.gitlab|org\.bitbucket|com\.github|org\.codeberg|co\.huggingface)(?:\.|$)/;

/** One part of a name, without a dot. Also an org that is not a domain. */
export function isLevel(value) {
  return typeof value === "string" && LEVEL.test(value);
}

/** `com.acme`, for the owner of acme.com. About the spelling alone. */
export function isDomainOrg(value) {
  if (typeof value !== "string" || value.length > MAX_NAME - 4 || CODE_HOST.test(value)) return false;
  const labels = value.split(".");
  return labels.length > 1 && labels.every((label) => DOMAIN_LABEL.test(label)) && !/^[0-9]+$/.test(labels[0]);
}

export const isOrg = (value) => isLevel(value) || isDomainOrg(value);

/** acme.com for `com.acme`, and the other way round. */
export const reversed = (domain) => domain.split(".").reverse().join(".");

/** Split a path segment, or return null when it is not a package name. */
export function splitPackageSegment(segment) {
  if (typeof segment !== "string" || segment.length > 129) return null;
  const parts = segment.split(".");
  if (parts.length === 1) return OLD_LEVEL.test(segment) ? { project: null, name: segment } : null;
  // `z1_` marks an encoded name from another registry, so no project has it.
  if (parts.length !== 2 || !parts.every(isLevel) || segment.startsWith("z1_")) return null;
  return { project: parts[0], name: parts[1] };
}

export function isPackageCoordinate(org, segment) {
  const split = splitPackageSegment(segment);
  if (!split || typeof org !== "string") return false;
  if (split.project === null) return OLD_LEVEL.test(org);
  return isLevel(org) || (isDomainOrg(org) && org.length + segment.length < MAX_NAME);
}

/** An org as people write it: `@acme`, or `com.acme` for a domain. */
export const orgName = (org) => (org.includes(".") ? org : `@${org}`);

/** `@acme.net.http`, `com.acme.net.http`, or `acme/http` for an older two-level package. */
export const packageName = (org, segment) => (segment.includes(".") ? `${orgName(org)}.${segment}` : `${org}/${segment}`);

/** `{ org, name }` for a full name with a project, where `name` is the path segment. Otherwise null. */
export function parsePackageName(text) {
  const parts = text.replace(/^@/, "").split(".");
  const org = parts.slice(0, -2).join(".");
  const name = parts.slice(-2).join(".");
  return isPackageCoordinate(org, name) && packageName(org, name) === text ? { org, name } : null;
}

/** Two usernames with one key differ only in `-`; only one may exist. */
export const usernameKey = (username) => username.replaceAll("-", "");

/** Two names with one key differ only in `-` and `_`; only one may exist. */
export function collisionKey(name) {
  return name.replaceAll("_", "-");
}
