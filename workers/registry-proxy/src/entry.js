import { meter } from "../../shared/download.js";
export { DownloadBudget } from "./budget.js";
import registryWorker from "./index.js";
import {
  handleNativeGateway,
  parseNativeGatewayPath,
} from "../../shared/native-gateway.js";
import { handleMirror, isMirrorFile, parseMirrorPath } from "../../shared/native-mirror.js";
import { overInstallLimit } from "../../shared/read-limit.js";

/**
 * Cloudflare entry point for registry.zpkg.net.
 *
 * The implementation in index.js is deliberately runtime-neutral so Node's
 * contract tests can exercise it directly. This boundary adds the one piece
 * of deployment evidence every response must carry: proof that the registry
 * Worker, rather than an origin or a generic Cloudflare error page, produced
 * the response.
 *
 * Native ecosystem wire protocols are intercepted here, before the ordinary
 * Zed registry state machine. They have their own finite provider catalog and
 * read-only state machine, so complex Maven/Go/Conda/OCI coordinates never
 * need to be weakened into the Zed `org/name` route grammar. They count
 * towards the same budget for installs as every other lookup.
 */
export default {
  async fetch(request, env, context) {
    const url = new URL(request.url);
    let response;

    const native = parseNativeGatewayPath(url.pathname);
    if (native) {
      response = ["GET", "HEAD"].includes(request.method) && (await overInstallLimit(request, env))
        ? tooManyRequests()
        : await handleNativeGateway(request, env);
    } else if (parseMirrorPath(url.pathname)) {
      response = (await overInstallLimit(request, env)) ? tooManyRequests() : await handleMirror(request, env);
    } else {
      response = await registryWorker.fetch(request, env, context);
    }

    if (url.pathname.startsWith("/v1/artifacts/") || native || isMirrorFile(url.pathname)) {
      response = await meter(request, env, response);
    }
    const headers = new Headers(response.headers);
    headers.set("x-zed-edge", "registry");

    return new Response(request.method === "HEAD" ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};

function tooManyRequests() {
  return new Response(JSON.stringify({ error: "rate_limited", message: "too many requests from this address; try again in a minute" }), {
    status: 429,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*", "retry-after": "60" },
  });
}

export { site } from "./site.js";
export { OrgLock } from "../../shared/org-lock.js";
