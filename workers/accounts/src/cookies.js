export const SESSION_COOKIE = "__Host-zpkg_session";
export const LOGIN_COOKIE = "__Host-zpkg_login";
export const SIGNUP_COOKIE = "__Host-zpkg_signup";

export function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null;
  }
  return null;
}

export function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
