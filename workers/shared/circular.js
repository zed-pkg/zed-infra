/**
 * Would this version make packages depend on each other in a circle?
 *
 * Only the version that closes a circle can be recognized: the first package
 * of it names one that does not exist yet. So this follows what the new version
 * depends on, through the versions that an installer would take now, until it
 * comes back to the package itself. Older versions are left out on purpose.
 * Two packages that once depended on each other the other way round are fine.
 */
import { isPackageCoordinate, packageName, parsePackageName, splitPackageSegment } from "./package-segment.js";

export const MAX_DEPENDENCIES = 1000;
/** How many versions one upload may make us read. */
export const MAX_FOLLOWED = 200;
const MAX_REQUIREMENT = 128;

/** `{ org, name }` of a dependency in this registry, or null for anything else. */
function coordinate(text) {
  const parsed = parsePackageName(text);
  if (parsed) return parsed;
  const [org, name, more] = text.split("/");
  const old = more === undefined && isPackageCoordinate(org, name) && splitPackageSegment(name).project === null;
  return old ? { org, name } : null;
}

/** The dependencies worth keeping with a version: those from this registry. */
export function ownDependencies(declared) {
  if (typeof declared !== "object" || declared === null) return {};
  return Object.fromEntries(
    Object.entries(declared).filter(
      ([name, wanted]) => typeof wanted === "string" && wanted.length <= MAX_REQUIREMENT && coordinate(name) !== null,
    ),
  );
}

/**
 * `{ path }` when the version closes a circle, `{ tooMany: true }` when there is
 * too much to follow, or null. `versionsOf({ org, name })` gives the versions
 * that can be installed, and `dependenciesOf({ org, name, version })` what
 * `ownDependencies` kept of one.
 */
export async function findCircle({ org, name, version }, dependencies, { versionsOf, dependenciesOf }) {
  const self = packageName(org, name);
  const seen = new Set();
  let level = [{ path: [`${self}@${version}`], dependencies }];
  while (level.length > 0) {
    const closing = level.find((at) => Object.hasOwn(at.dependencies, self));
    if (closing) return { path: [...closing.path, self] };

    const wanted = new Map();
    for (const { path, dependencies: names } of level) {
      for (const [dependency, requirement] of Object.entries(names)) {
        const key = `${dependency} ${requirement}`;
        if (!seen.has(key)) wanted.set(key, { path, dependency, requirement });
        seen.add(key);
      }
    }
    if (seen.size > MAX_FOLLOWED) return { tooMany: true };
    const next = await Promise.all(
      [...wanted.values()].map(async ({ path, dependency, requirement }) => {
        const at = coordinate(dependency);
        const chosen = newest(requirement, await versionsOf(at));
        return Promise.all(chosen.map(async (version) => (
          { path: [...path, `${dependency}@${version}`], dependencies: await dependenciesOf({ ...at, version }) })));
      }),
    );
    level = next.flat();
  }
  return null;
}

// From here on: how `zed` reads versions and ranges, which is `version.rs` in
// zed-interfaces and, for the ranges, the crate `semver`. The cases in the
// test come from there.
const NUMBER = "(0|[1-9][0-9]*)";
const PRE = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
const SUFFIX = `(?:-(${PRE}(?:\\.${PRE})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`;
const SEMVER = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}${SUFFIX}$`);
const CALENDAR = /^([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?(?:-(.+))?$/;
const PYTHON = /^([0-9.]*?)\.*([a-z]+)([0-9]*)$/;
const PYTHON_LABELS = { a: "alpha", alpha: "alpha", b: "beta", beta: "beta", c: "rc", rc: "rc", pre: "rc", preview: "rc", dev: "dev", post: "", rev: "", r: "" };
const COMPARATOR = new RegExp(`^ *(>=|<=|[\\^~=<>])? *${NUMBER}(?:\\.(?:${NUMBER}|([*xX]))(?:\\.(?:${NUMBER}|([*xX]))${SUFFIX})?)? *$`);
const MAX_NUMBER = 2n ** 64n - 1n;
const MAX_COMPARATORS = 32;

/**
 * The versions an installer may take: the highest that fits, in each spelling
 * that it was published in, such as `1.0.0` and `v1.0.0`. Empty when none does.
 */
export function newest(requirement, versions) {
  const fits = range(requirement) ?? range(requirement.trim().split(/\s+/).join(","));
  if (fits === null) return versions.filter((version) => version === requirement);
  const found = versions.map((text) => ({ text, at: readVersion(text) })).filter(({ at }) => at !== null && fits(at));
  const best = found.reduce((top, { at }) => (top === null || compare(at, top) > 0 ? at : top), null);
  return found.filter(({ at }) => compare(at, best) === 0).map(({ text }) => text);
}

/** `{ numbers, pre }`, where `pre` is "" for a finished version. Null for a name such as `beta-one`. */
function readVersion(text) {
  const plain = text.replace(/^v/, "");
  return semver(text) ?? semver(plain) ?? semver(plain.split("+")[0]) ?? calendar(plain) ?? python(plain.toLowerCase());
}

const version = (numbers, pre) => (numbers.every((number) => number <= MAX_NUMBER) ? { numbers, pre } : null);

function semver(text) {
  const match = SEMVER.exec(text);
  return match && version(match.slice(1, 4).map(BigInt), match[4] ?? "");
}

/** `2026.07` is 2026.7.0. */
function calendar(text) {
  const match = CALENDAR.exec(text);
  return match && semver(match.slice(1, 4).map((part) => BigInt(part ?? 0)).join(".") + (match[4] === undefined ? "" : `-${match[4]}`));
}

/** `1.2rc1` is 1.2.0-rc.1, and `1.2.post1` counts as 1.2.0. */
function python(text) {
  const match = PYTHON.exec(text);
  const label = match && Object.hasOwn(PYTHON_LABELS, match[2]) ? PYTHON_LABELS[match[2]] : null;
  const release = match?.[1].split(".").filter((part) => part !== "") ?? [];
  if (label === null || release.length > 3) return null;
  const core = [0, 1, 2].map((i) => BigInt(release[i] ?? 0)).join(".");
  return semver(label === "" ? core : `${core}-${label}.${match[3] === "" ? 0 : match[3]}`);
}

function compare(a, b) {
  const at = a.numbers.findIndex((number, i) => number !== b.numbers[i]);
  return at === -1 ? comparePre(a.pre, b.pre) : a.numbers[at] > b.numbers[at] ? 1 : -1;
}

function comparePre(a, b) {
  if (a === b) return 0;
  if (a === "" || b === "") return a === "" ? 1 : -1;
  const [left, right] = [a.split("."), b.split(".")];
  const at = left.findIndex((part, i) => part !== right[i]);
  if (at === -1 || right[at] === undefined) return left.length - right.length;
  const [x, y] = [left[at], right[at]].map((part) => (/^[0-9]+$/.test(part) ? BigInt(part) : part));
  if (typeof x === typeof y) return x > y ? 1 : -1;
  return typeof x === "string" ? 1 : -1;
}

/** A test for `^1.2`, `>=1, <3` and the like, or null when this is not a range. */
function range(text) {
  if (/^ *[*xX] *$/.test(text)) return ({ pre }) => pre === "";
  const comparators = text.split(",").map(comparator);
  if (comparators.includes(null) || comparators.length > MAX_COMPARATORS) return null;
  return (at) =>
    comparators.every((one) => allows(one, at)) &&
    // Only who asks for a pre-release of this very version gets one.
    (at.pre === "" || comparators.some(({ numbers, pre }) => pre !== "" && numbers.every((number, i) => number === at.numbers[i])));
}

/** `{ operator, numbers, pre }` with one to three numbers. */
function comparator(text) {
  const match = COMPARATOR.exec(text);
  if (match === null) return null;
  const [, operator, major, minor, anyMinor, patch, anyPatch, pre = ""] = match;
  if ((anyMinor && patch !== undefined) || (anyPatch && /[-+]/.test(text))) return null;
  const numbers = [major, minor, patch].filter((part) => part !== undefined).map(BigInt);
  if (numbers.some((number) => number > MAX_NUMBER)) return null;
  return { operator: operator ?? (anyMinor || anyPatch ? "=" : "^"), numbers, pre };
}

function allows({ operator, numbers, pre }, at) {
  const differs = numbers.findIndex((number, i) => number !== at.numbers[i]);
  const same = differs === -1;
  const later = same ? null : at.numbers[differs] > numbers[differs];
  const equal = same && at.pre === pre;
  const full = numbers.length === 3;
  const order = same ? comparePre(at.pre, pre) : 0;
  switch (operator) {
    case "=": return equal;
    case ">": return same ? full && order > 0 : later;
    case ">=": return equal || (same ? full && order > 0 : later);
    case "<": return same ? full && order < 0 : !later;
    case "<=": return equal || (same ? full && order < 0 : !later);
    case "~": return same ? order >= 0 : differs === 2 && later;
    default: {
      // `^`: the first number that is not 0 has to stay.
      if (same) return !full || order >= 0;
      const kept = numbers.findIndex((number) => number > 0n);
      return kept !== -1 && differs > kept && later;
    }
  }
}
