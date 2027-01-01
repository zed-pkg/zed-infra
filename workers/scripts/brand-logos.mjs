#!/usr/bin/env node
/**
 * Fetch the logos of the companies and projects in `reserved_orgs`, so that an
 * org has one from the moment its owner gets the name.
 *
 *   npm pack simple-icons@16.42.0 && tar xzf simple-icons-*.tgz
 *   GITHUB_TOKEN=... node scripts/brand-logos.mjs <folder of simple-icons>
 *
 * It writes `accounts/public/brands/` and `accounts/src/brands.js`. Each name gets the
 * first of these that exists:
 *
 * 1. Simple Icons, where the drawing is in the public domain (CC0);
 * 2. the picture of the GitHub organization of that name, if GitHub has
 *    verified its domain and the domain has that name too, or if we checked it
 *    by hand (`SAME`);
 * 3. the icon of the website <name>.com.
 *
 * The logos stay trademarks of their owners. They are only for the org of that
 * owner (`brandLogo` in accounts/src/logos.js). Look at every new one before
 * you commit it, and put wrong ones into `WRONG`.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import sharp from "sharp";

const SIDE = 96;
const MIN_SIDE = 48;
const AT_ONCE = 24;
const TIMEOUT_MS = 8000;

/** GitHub organizations whose domain is not the reserved name, looked up by hand. */
const SAME = new Set([
  "aliyun", "apolloio", "aquasecurity", "bellcanada", "bloomberg", "checkly", "cockroachdb", "denoland", "dotnet",
  "electronicarts", "genentech", "ledgerhq", "matchgroup", "messagebird", "mondaycom", "perplexityai", "planetlabs",
  "postgres", "saltstack", "springframework", "swiftlang", "tektronix", "tencentcloud", "texasinstruments", "vitejs",
]);
/** What we found for these names was a namesake, a parked domain, the logo of another product, or nothing that one can recognize. */
const WRONG = new Set(`
  alphabet appnexus argoproj aruba atos autoscout berkeley bethesda boe branchio caltech cambridge cerebras
  consolidatededison cox crossplane didi divvy dole doubleclick eclipse eclipsefoundation eightbyeight fedora fico
  fitch gemini greatwall handelsbanken heineken hermes hortonworks invision javascript jenkins kpmg lenovogroup
  lincoln lloyds magento makecom mandiant marketo merckco minimax mistral mondelez montecarlo ogilvy onedrive pinecone
  publicissapient pubmatic refinitiv rocketlab ruby safran sandvik schwarzgruppe sheraton skype starburst tailwind
  teams teva thales tiffany unitytechnologies varnish visainc voxmedia warnerbrosdiscovery westin xilinx yale yarn`.trim().split(/\s+/));

const root = new URL("../", import.meta.url);
const folder = new URL("accounts/public/brands/", root);

const names = [...readFileSync(new URL("registry-db/migrations/0006_reserved_orgs.sql", root), "utf8").matchAll(/\('([a-z0-9]+)'\)/g)]
  .map(([, name]) => name)
  .filter((name) => !WRONG.has(name));

const keyOf = (title) => title.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");

/** SVGs by name. Icons with a licence of their own are left out. */
function drawn(source) {
  const icons = JSON.parse(readFileSync(join(source, "data/simple-icons.json"), "utf8")).filter(({ license }) => !license);
  const found = new Map();
  for (const { title, slug, hex } of icons) {
    const [, path] = /<path d="([MmZzLlHhVvCcSsQqTtAa0-9eE.,\s-]+)"\/>/.exec(readFileSync(join(source, "icons", `${slug ?? keyOf(title)}.svg`), "utf8")) ?? [];
    if (!path || !/^[0-9A-F]{6}$/i.test(hex)) throw new Error(`unexpected icon ${title}`);
    // On white, so a white logo would not show.
    const fill = /^[ef].[ef].[ef].$/i.test(hex) ? "111" : hex;
    found.set(keyOf(title), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-3 -3 30 30"><path fill="#${fill}" d="${path}"/></svg>`);
  }
  return found;
}

async function onGithub(wanted) {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, "user-agent": "brand-logos" },
    body: JSON.stringify({ query: `{${wanted.map((name, n) => `o${n}:organization(login:"${name}"){isVerified websiteUrl avatarUrl(size:200)}`).join(" ")}}` }),
  });
  const { data } = await response.json();
  return wanted.flatMap((name, n) => {
    const org = data?.[`o${n}`];
    return org?.isVerified && (SAME.has(name) || hostOf(org.websiteUrl).split(".").some((label) => keyOf(label) === name)) ? [[name, org.avatarUrl]] : [];
  });
}

function hostOf(site) {
  const url = /^https?:/.test(site ?? "") ? site : `https://${site}`;
  return URL.canParse(url) ? new URL(url).hostname : "";
}

async function picture(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const image = sharp(Buffer.from(await response.arrayBuffer()));
    const { width, height } = await image.metadata();
    if (width !== height || width < MIN_SIDE) return null;
    return await image.resize(SIDE, SIDE).webp({ quality: 82 }).toBuffer();
  } catch {
    return null;
  }
}

async function inTurn(items, work) {
  const waiting = [...items];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let item; (item = waiting.shift()) !== undefined; ) await work(item);
  }));
}

const svgs = drawn(process.argv[2]);
const pictures = new Map();
const counts = { drawn: 0, github: 0, website: 0 };
const groups = Array.from({ length: Math.ceil(names.length / 80) }, (_, n) => names.slice(n * 80, n * 80 + 80).filter((name) => !svgs.has(name)));
const avatars = new Map((await Promise.all(groups.map(onGithub))).flat());

await inTurn(names, async (name) => {
  if (svgs.has(name)) {
    counts.drawn += 1;
    return;
  }
  const avatar = avatars.has(name) ? await picture(avatars.get(name)) : null;
  const found = avatar ?? (await picture(`https://www.google.com/s2/favicons?domain=${name}.com&sz=128`));
  if (!found) return;
  counts[avatar ? "github" : "website"] += 1;
  pictures.set(name, found);
});

rmSync(folder, { recursive: true, force: true });
mkdirSync(folder, { recursive: true });
for (const name of names) {
  if (svgs.has(name)) writeFileSync(new URL(`${name}.svg`, folder), svgs.get(name));
  else if (pictures.has(name)) writeFileSync(new URL(`${name}.webp`, folder), pictures.get(name));
}
const list = (ending) => readdirSync(folder).filter((file) => file.endsWith(ending)).map((file) => file.slice(0, -ending.length)).sort();
const text = (items) => items.join(" ").replace(/(.{1,110})(?: |$)/g, "  $1\n");
writeFileSync(
  new URL("accounts/src/brands.js", root),
  `/** Reserved names with a logo in ../public/brands. Written by scripts/brand-logos.mjs. */\nexport const DRAWN = \`\n${text(list(".svg"))}\`;\nexport const PICTURES = \`\n${text(list(".webp"))}\`;\n`,
);
console.log(counts, "without a logo:", names.length - counts.drawn - pictures.size);
