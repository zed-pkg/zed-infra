/**
 * Reads that need no sign-in and use the database, so each address gets a
 * budget. The registry and the website share it: both bind `READ_LIMIT` with
 * the same `namespace_id`. One household holds a whole /64 of IPv6 addresses.
 */
export async function overReadLimit(request, env) {
  if (!env.READ_LIMIT) return false;
  const address = request.headers.get("cf-connecting-ip") ?? "";
  const key = address.includes(":") ? address.split("::")[0].split(":").slice(0, 4).join(":") : address;
  return !(await env.READ_LIMIT.limit({ key })).success;
}
