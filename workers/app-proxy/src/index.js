/**
 * app.zpkg.net: the website where people manage their packages. The accounts
 * Worker is the website; this one only holds the address.
 */
export default {
  async fetch(request, env) {
    const answer = await env.ACCOUNTS.fetch(request);
    const labelled = new Response(answer.body, answer);
    labelled.headers.set("x-zed-edge", "app.zpkg.net");
    // Apply to errors, redirects and JSON responses too. Preserve intentional public asset caching.
    if (answer.headers.has("set-cookie") || request.headers.has("authorization") ||
        request.headers.has("cookie") || !answer.ok || /^(text\/html|application\/json)\b/i.test(answer.headers.get("content-type") ?? "")) {
      labelled.headers.set("cache-control", "no-store");
      labelled.headers.delete("cdn-cache-control");
      labelled.headers.delete("cloudflare-cdn-cache-control");
    }
    labelled.headers.set("x-content-type-options", "nosniff");
    labelled.headers.set("x-frame-options", "DENY");
    labelled.headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
    if (!labelled.headers.has("referrer-policy")) labelled.headers.set("referrer-policy", "same-origin");
    return labelled;
  },
};
