/** JSON from another service. Any failure is null: the caller cannot tell more either. */
export async function askJson(url, init = {}) {
  try {
    const headers = { accept: "application/json", "user-agent": "zpkg-accounts", ...init.headers };
    const response = await fetch(url, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(8000) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

export const basic = (id, secret) => `Basic ${btoa(`${id}:${secret}`)}`;
export const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` } });
