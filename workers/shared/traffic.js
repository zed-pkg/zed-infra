import { addressKey } from "./read-limit.js";

export function refusal(status = 429) {
  return Response.json({ error: status === 429 ? "rate_limited" : "unavailable" }, {
    status, headers: { "cache-control": "no-store", "retry-after": "60" },
  });
}

// No user-controlled query strings, usernames or tokens in counter keys.
export function routeBudget(method, path) {
  if (path === "/signup") return method === "POST" ? "SIGNUP_LIMIT" : "LOGIN_LIMIT";
  if (["/login", "/passkey", "/callback", "/choose", "/show", "/account/connect"].includes(path)) return "LOGIN_LIMIT";
  if (method !== "POST") return null;
  if (["/verify", "/account/authenticator/check", "/account/emails/confirm", "/verify/email", "/domains/code"].includes(path)) return "VERIFY_LIMIT";
  if (["/account/emails", "/domains/mail", "/verify/email/send"].includes(path)) return "MAIL_LIMIT";
  if (["/account/recovery", "/account/authenticator", "/tokens", "/keys", "/keys/end", "/codes", "/cli/allow", "/account/passkeys", "/account/passkeys/save", "/account/passkeys/remove"].includes(path)) return "SENSITIVE_LIMIT";
  return null;
}

async function check(binding, key) {
  if (!binding) return null; // offline worker fixtures
  try {
    return (await binding.limit({ key })).success ? null : refusal();
  } catch {
    return refusal(503);
  }
}

export function mcpGate(request, env) {
  return check(env.MCP_IP_LIMIT, addressKey(request) || "unknown");
}

export async function siteGate(request, env, url, user = null) {
  const budget = routeBudget(request.method, url.pathname);
  if (user) return budget ? check(env[budget], "user:" + user.id) : null;
  const key = addressKey(request) || "unknown";
  const page = await check(env.PAGE_LIMIT, key);
  if (page || !budget) return page;
  return check(env[budget], "ip:" + key);
}

export async function identityGate(binding, person, account) {
  const subject = account ? ["account", account.id] : ["provider", person.provider, person.subject];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(subject)));
  return check(binding, "subject:" + btoa(String.fromCharCode(...new Uint8Array(digest))));
}
