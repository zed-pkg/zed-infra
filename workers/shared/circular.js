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
        const chosen = exactly(requirement) ?? newest(requirement, await versionsOf(at));
        if (chosen === null) return null;
        return { path: [...path, `${dependency}@${chosen}`], dependencies: await dependenciesOf({ ...at, version: chosen }) };
      }),
    );
    level = next.filter((found) => found !== null);
  }
  return null;
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const COMPARATOR = /^(\^|~|=|>=|>|<=|<)?\s*(\d+|[*xX])(?:\.(\d+|[*xX]))?(?:\.(\d+|[*xX]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const exactly = (requirement) => {
  const version = /^=\s*(.+)$/.exec(requirement)?.[1];
  return version !== undefined && VERSION.test(version) ? version : null;
};

/** The version an installer takes, with the rules of Cargo that `zed` follows. Null when none fits. */
export function newest(requirement, versions) {
  const fits = range(requirement);
  const known = versions.map((text) => ({ text, at: read(VERSION.exec(text)) })).filter(({ at }) => at !== null);
  const found = known.filter(({ at }) => fits(at)).sort((a, b) => compare(b.at, a.at));
  return found[0]?.text ?? null;
}

const read = (match) => match && { numbers: match.slice(1, 4).map(Number), pre: match[4] ?? null };

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] - b.numbers[i];
  if (a.pre === b.pre) return 0;
  if (a.pre === null || b.pre === null) return a.pre === null ? 1 : -1;
  const [left, right] = [a.pre.split("."), b.pre.split(".")];
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] === right[i]) continue;
    const [x, y] = [left[i], right[i]].map((part) => (/^\d+$/.test(part) ? Number(part) : part));
    if (typeof x === typeof y) return x < y ? -1 : 1;
    return typeof x === "number" ? -1 : 1;
  }
  return left.length - right.length;
}

/** A test for `^1.2`, `>=1, <3` and the like. What we cannot read allows everything. */
function range(requirement) {
  const parts = requirement.split(",").map((part) => COMPARATOR.exec(part.trim()));
  if (parts.includes(null)) return () => true;
  const tests = parts.map(comparator);
  const wantsPre = parts.some((part) => part[5] !== undefined);
  return (version) => (version.pre === null || wantsPre) && tests.every((test) => test(version));
}

function comparator([, operator, ...written]) {
  const pre = written[3] ?? null;
  const open = written.slice(0, 3).findIndex((part) => part === undefined || !/^\d+$/.test(part));
  const given = open === -1 ? 3 : open;
  if (given === 0) return () => true;
  const numbers = [0, 1, 2].map((i) => (i < given ? Number(written[i]) : 0));
  const from = { numbers, pre };
  /** The first version after all that share the first `count` numbers. */
  const after = (count) => ({ numbers: numbers.map((n, i) => (i < count - 1 ? n : i === count - 1 ? n + 1 : 0)), pre: null });
  const atLeast = (bound) => (version) => compare(version, bound) >= 0;
  const below = (bound) => (version) => compare(version, bound) < 0;
  const both = (a, b) => (version) => a(version) && b(version);
  const wildcard = operator === undefined && written.slice(0, 3).some((part) => part !== undefined && !/^\d+$/.test(part));
  switch (wildcard ? "~" : (operator ?? "^")) {
    case "^": {
      const first = numbers.findIndex((n) => n > 0);
      return both(atLeast(from), below(after(first === -1 || first >= given ? given : first + 1)));
    }
    case "~": return both(atLeast(from), below(after(Math.min(given, 2))));
    case "=": return given === 3 ? (version) => compare(version, from) === 0 : both(atLeast(from), below(after(given)));
    case ">=": return atLeast(from);
    case ">": return given === 3 ? (version) => compare(version, from) > 0 : atLeast(after(given));
    case "<": return below(from);
    default: return given === 3 ? (version) => compare(version, from) <= 0 : below(after(given));
  }
}
