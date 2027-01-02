import { addressKey } from "./read-limit.js";

const decode = hex => Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));
const encoder = new TextEncoder();

// Self-issued keys can select the CLI tier. They never grant authority or lift
// the network cap. Missing, stale and malformed proofs use anonymous limits.
export async function installation(request, now) {
  const header = request.headers.get("x-zpkg-install") ?? "";
  const match = /^v1\.([0-9]{10})\.([a-f0-9]{64})\.([a-f0-9]{128})$/.exec(header);
  if (!match || Math.abs(Number(match[1]) - now) > 90) return null;
  const [, time, key, signature] = match;
  const url = new URL(request.url);
  const message = ["zpkg-download-v1", time, request.method, url.origin, url.pathname + url.search].join("\n");
  try {
    const pub = await crypto.subtle.importKey("raw", decode(key), "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", pub, decode(signature), encoder.encode(message)) ? key : null;
  } catch {
    return null;
  }
}

async function reserve(namespace, key, size, anonymous = false) {
  const stub = namespace.get(namespace.idFromName(key));
  const result = await stub.fetch("https://internal/reserve", {
    method: "POST", body: JSON.stringify({ network: key.startsWith("ip:"), anonymous, size }),
  });
  if (result.status === 429) return Number(result.headers.get("retry-after")) || 60;
  if (!result.ok) throw new Error("budget unavailable");
  return 0;
}

export async function meter(request, env, response) {
  const address = addressKey(request);
  // Registry -> CDN requests carry only conditional headers. Count at ingress.
  if (!env.DOWNLOADS || !address || request.method !== "GET" ||
      ![200, 206].includes(response.status) || !response.body) return response;
  const length = response.headers.get("content-length");
  const size = length && /^\d+$/.test(length) && Number.isSafeInteger(+length)
    ? +length : 110 * 1024 * 1024;
  let retry;
  try {
    const key = await installation(request, Math.floor(Date.now() / 1000));
    // Reserve against the network first to bound per-key object creation.
    retry = await reserve(env.DOWNLOADS, "ip:" + address, size, !key);
    if (!retry && key) retry = await reserve(env.DOWNLOADS, "key:" + key, size);
  } catch {
    console.error("download budget unavailable");
    return response; // retain install availability and the independent edge limit
  }
  if (!retry) return response;
  void response.body.cancel().catch(() => {});
  return Response.json({ error: "rate_limited" }, {
    status: 429,
    headers: { "cache-control": "no-store", "retry-after": String(retry), "access-control-allow-origin": "*" },
  });
}
