/**
 * Budgets for what needs no sign-in, by address. Cloudflare counts them in each
 * of its locations and roughly, which is enough to stop a flood.
 */

/** One household holds a whole /64 of IPv6 addresses. */
function addressKey(request) {
  const address = request.headers.get("cf-connecting-ip") ?? "";
  return address.includes(":") ? address.split("::")[0].split(":").slice(0, 4).join(":") : address;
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
