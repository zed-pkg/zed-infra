/**
 * The pictures next to orgs and packages.
 *
 * - An org has the one that its owner uploaded. A company that got its reserved
 *   name from us has its logo until then (`../public/brands`). Any other org
 *   has the mark of zed.
 * - A package has the one that its owner uploaded. Otherwise it shows the code
 *   hosts where its source and its mirrors are, drawn here for any set of them.
 */

import { iconsOf } from "../../shared/icons.js";
import { sourceHosts } from "../../shared/source-hosts.js";
import { DRAWN, PICTURES } from "./brands.js";
import { mark, markName } from "./icons.js";

const brands = new Map([[DRAWN, "svg"], [PICTURES, "webp"]].flatMap(([names, ending]) => names.trim().split(/\s+/).map((name) => [name, `/brands/${name}.${ending}`])));

/** The logo of a well-known company. Names are reserved without `-` and `_`. */
export const brandLogo = (slug) => brands.get(slug.replace(/[-_]/g, "")) ?? null;

const image = (address, size) => `<img class="logo" src="${address}" width="${size}" height="${size}" alt="" loading="lazy">`;
const drawing = (size, content, label) =>
  `<svg class="logo" width="${size}" height="${size}" viewBox="0 0 24 24" ${label ? `role="img" aria-label="${label}"` : 'aria-hidden="true"'}>${content}</svg>`;

/** The mark of zed, as on zpkg.net. */
export const zedLogo = (size) =>
  drawing(size, '<rect width="24" height="24" rx="5" fill="#0a0a0b"/><path d="M5.25 5.6h13.5v3h-13.5zM15.75 8.6h3L8.25 15.4h-3z" fill="#ff7a1a"/><path d="M5.25 15.4h13.5v3H5.25z" fill="#8fd3f4"/>');

/** One picture for any set of hosts: a grid of their marks. */
export function hostsLogo(hosts, size) {
  if (hosts.length === 0) return zedLogo(size);
  const perRow = Math.ceil(Math.sqrt(hosts.length));
  const cell = 24 / perRow;
  const side = hosts.length === 1 ? 16 : cell * 0.78;
  const top = (24 - Math.ceil(hosts.length / perRow) * cell) / 2;
  const marks = hosts.map((host, n) => {
    const row = Math.floor(n / perRow);
    const inRow = Math.min(perRow, hosts.length - row * perRow);
    const left = (24 - inRow * cell) / 2 + (n % perRow) * cell;
    return mark(host, left + (cell - side) / 2, top + row * cell + (cell - side) / 2, side);
  });
  const names = hosts.map(markName).join(", ");
  return drawing(size, `<title>${names}</title><rect width="24" height="24" rx="5" fill="#8883"/>${marks.join("")}`, names);
}

/** Loads what these need, and returns what writes their HTML. `refs` are `{ org, name }`, without a name for only the org. */
export async function logosOf(db, refs) {
  const { orgs, packages } = refs.length ? await iconsOf(db, refs) : { orgs: [], packages: [] };
  const byOrg = new Map(orgs.map((row) => [row.slug, row]));
  const byPackage = new Map(packages.map((row) => [`${row.org}/${row.name}`, row]));
  return {
    /** Whether an owner uploaded one. */
    hasOwn: (org, name) => Boolean((name ? byPackage.get(`${org}/${name}`) : byOrg.get(org))?.icon),
    org(slug, size = 24) {
      const { icon, given } = byOrg.get(slug) ?? {};
      const address = icon ? `/icons/${icon}` : given ? brandLogo(slug) : null;
      return address ? image(address, size) : zedLogo(size);
    },
    package(org, name, size = 24) {
      const { icon, hosts, repo_url: repository } = byPackage.get(`${org}/${name}`) ?? {};
      if (icon) return image(`/icons/${icon}`, size);
      return hostsLogo(hosts ? hosts.split(" ") : sourceHosts(repository), size);
    },
  };
}

/** A logo with a name and what stands below it. Both are HTML. */
export const withLogo = (logo, text) => `<div class="named">${logo}<div>${text}</div></div>`;
