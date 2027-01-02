/**
 * Budgets for what needs no sign-in, by address. Cloudflare counts them in each
 * of its locations and roughly, which is enough to stop a flood.
 */

/** One household holds a whole /64 of IPv6 addresses. */
export function addressKey(request) {
  const address = request.headers.get("cf-connecting-ip") ?? "";
  if (!address.includes(":")) return address;
  // Expand compressed zeros before selecting the high 64 bits.
  try {
    const ip = new URL("http://[" + address + "]/").hostname.slice(1, -1);
    const [left, right] = ip.split("::").map(part => part ? part.split(":") : []);
    const parts = right ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
    if (parts.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
      return parts.slice(6).flatMap(x => [parseInt(x, 16) >> 8, parseInt(x, 16) & 255]).join(".");
    }
    return parts.slice(0, 4).join(":");
  } catch {
    return "invalid";
  }
}

/**
 * Reads that use the database. The registry and the website share this budget:
 * both bind `READ_LIMIT` with the same `namespace_id`.
 */
export async function overReadLimit(request, env) {
  return Boolean(env.READ_LIMIT) && !(await env.READ_LIMIT.limit({ key: addressKey(request) })).success;
}

/** The two lists with a search on the website. They ask while people type, so they have a budget of their own. */
export async function overBrowseLimit(request, env) {
  return Boolean(env.BROWSE_LIMIT) && !(await env.BROWSE_LIMIT.limit({ key: addressKey(request) })).success;
}

/**
 * Installs: looking up packages at the registry and downloading files from the
 * CDN, which share `INSTALL_LIMIT`. An office, a VPN or a CI service can be
 * behind one address, so the budget is large.
 *
 * A request from another of our Workers has no address and was counted there.
 * When the counter fails, installs go on.
 */
export async function overInstallLimit(request, env) {
  const key = addressKey(request);
  if (!env.INSTALL_LIMIT || key === "") return false;
  try {
    return !(await env.INSTALL_LIMIT.limit({ key })).success;
  } catch (error) {
    console.error("install limit failed", error);
    return false;
  }
}
