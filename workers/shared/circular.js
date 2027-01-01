/**
 * Packages that depend on each other in a circle. They compile and install, but
 * cannot be published: no one of them can be released or checked alone.
 *
 * This follows what a new version depends on, down to the last dependency,
 * through the versions that an installer would take now. Every circle it meets
 * counts, also one that the new version only leads to. Older versions are left
 * out on purpose: two packages that once depended on each other the other way
 * round are fine. `zed` has the same check, and `circular-publish-v1.json` has
 * the cases that both must pass.
 */
import { isPackageCoordinate, packageName, parsePackageName, splitPackageSegment } from "./package-segment.js";

export const MAX_DEPENDENCIES = 1000;
/** How many dependencies one upload may make us follow. Each is a read from R2, and a Worker has 1000. */
export const MAX_FOLLOWED = 400;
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
 * `{ circles }`, each a list of names that ends where it starts, or
 * `{ tooMany: true }` when there is too much to follow. `versionsOf` gets a
 * list of `{ org, name }` and gives the installable versions of each, and
 * `dependenciesOf({ org, name, version })` what `ownDependencies` kept of one.
 */
export async function findCircles({ org, name, version }, dependencies, { versionsOf, dependenciesOf }) {
  const self = packageName(org, name);
  const graph = new Map();
  const seen = new Set();
  let level = [{ name: self, version, dependencies }];
  while (level.length > 0) {
    const wanted = [];
    for (const at of level) {
      if (!graph.has(at.name)) graph.set(at.name, { version: at.version, needs: new Set() });
      for (const [dependency, requirement] of Object.entries(at.dependencies)) {
        graph.get(at.name).needs.add(dependency);
        const key = `${dependency} ${requirement}`;
        // Any version of the package itself closes the circle. What an older one needs does not matter.
        if (dependency !== self && !seen.has(key)) wanted.push({ dependency, requirement });
        seen.add(key);
      }
    }
    if (seen.size > MAX_FOLLOWED) return { tooMany: true };
    const places = wanted.map(({ dependency }) => coordinate(dependency));
    const versions = places.length > 0 ? await versionsOf(places) : [];
    const next = await Promise.all(
      wanted.map(async ({ dependency, requirement }, i) => {
        const at = places[i];
        const chosen = newest(requirement, versions[i]);
        return Promise.all(chosen.map(async (version) => (
          { name: dependency, version, dependencies: await dependenciesOf({ ...at, version }) })));
      }),
    );
    level = next.flat();
  }
  return { circles: circlesOf(graph) };
}

/** At least one circle for every package that is on one, each from its first name in the alphabet. */
function circlesOf(graph) {
  const core = onlyCircles(graph);
  const shown = new Set();
  const found = new Map();
  for (const start of [...core].sort()) {
    const members = shown.has(start) ? null : shortestWayBack(graph, core, start);
    if (members === null) continue;
    members.forEach((member) => shown.add(member));
    const first = members.indexOf([...members].sort()[0]);
    const path = [...members.slice(first), ...members.slice(0, first + 1)].map((member) => `${member}@${graph.get(member).version}`);
    found.set(path.join(), path);
  }
  return [...found.keys()].sort().map((key) => found.get(key));
}

/** What is left after taking away, again and again, each package that needs nothing of the rest. */
function onlyCircles(graph) {
  const neededBy = new Map([...graph.keys()].map((name) => [name, []]));
  const open = new Map();
  for (const [name, { needs }] of graph) {
    const known = [...needs].filter((need) => graph.has(need));
    open.set(name, known.length);
    known.forEach((need) => neededBy.get(need).push(name));
  }
  const done = [...open.keys()].filter((name) => open.get(name) === 0);
  while (done.length > 0) {
    const name = done.pop();
    open.delete(name);
    for (const user of neededBy.get(name)) {
      open.set(user, open.get(user) - 1);
      if (open.get(user) === 0) done.push(user);
    }
  }
  return new Set(open.keys());
}

function shortestWayBack(graph, core, start) {
  const cameFrom = new Map([[start, null]]);
  const queue = [start];
  for (const name of queue) {
    for (const next of [...graph.get(name).needs].sort()) {
      if (next === start) {
        const way = [];
        for (let at = name; at !== null; at = cameFrom.get(at)) way.unshift(at);
        return way;
      }
      if (core.has(next) && !cameFrom.has(next)) {
        cameFrom.set(next, name);
        queue.push(next);
      }
    }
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
