/**
 * The picture of an account, drawn from its id. Nobody uploads anything, and no
 * other site is asked, so there is nothing to check or to store but a number.
 */

import { createHash } from "node:crypto";

/** How many each account can choose from, and how many are shown at once. */
export const AVATARS = 120;
export const AVATARS_SHOWN = 12;
const SIDE = 5;

/** Number `choice` of this account, as an SVG of `size` pixels. */
export function avatar({ id, avatar: choice = 0 }, size) {
  const bytes = createHash("sha256").update(`${id}:${choice}`).digest();
  const hue = Math.round((bytes[0] * 360) / 256);
  let path = "";
  for (let y = 0; y < SIDE; y += 1) {
    // The right half mirrors the left one.
    for (let x = 0; x < Math.ceil(SIDE / 2); x += 1) {
      if (bytes[1 + y * 3 + x] % 2) continue;
      for (const at of new Set([x, SIDE - 1 - x])) path += `M${at + 1} ${y + 1}h1v1h-1z`;
    }
  }
  return `<svg class="avatar" width="${size}" height="${size}" viewBox="0 0 7 7" aria-hidden="true"><rect width="7" height="7" rx="1.5" fill="hsl(${hue} 55% 88%)"/><path d="${path || "M2 2h3v3h-3z"}" fill="hsl(${(hue + 20 + (bytes[16] % 60)) % 360} 60% 36%)"/></svg>`;
}
