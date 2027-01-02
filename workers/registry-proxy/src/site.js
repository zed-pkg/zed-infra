import { edgePublishEnabled, setYanked } from "../../shared/edge-publish.js";
import { jsonResponse } from "../../shared/github-fallback.js";
import { isPackageCoordinate } from "../../shared/package-segment.js";
import { isActiveUser } from "../../shared/registry-db.js";
import { claimFor, edgeIsBackend } from "./edge-backend.js";
import { packageFiles } from "./package-files.js";
import { webPublish } from "./web-publish.js";

/**
 * What app.zpkg.net may ask of the registry for a signed-in person.
 *
 * This is a named entry point: no address on the internet leads here, only
 * the service binding of the accounts Worker. That Worker has checked the
 * session and vouches for `userId`. Whether this person may act for the org
 * is still decided here, by the same code as for a token.
 *
 * `/files` is for everybody: it shows what anybody can install, and changes
 * nothing. So it needs no person, and works while changes are switched off.
 */
export const site = {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/files") {
      const wanted = await request.json();
      if (!isPackageCoordinate(wanted.org, wanted.name) || typeof wanted.version !== "string") return jsonResponse({ error: "not_found" }, 404);
      const { status, body } = await packageFiles(env, wanted);
      return jsonResponse(body, status);
    }
    if (!edgePublishEnabled(env) || !edgeIsBackend(env)) {
      return jsonResponse({ error: "registry_unavailable", detail: "changes are switched off" }, 503);
    }
    // An upload is a form with a file, as it came from the browser.
    const question = pathname === "/publish" ? { userId: request.headers.get("x-zpkg-user") } : await request.json();
    const { userId, org, name, version, yanked } = question;
    if (typeof userId !== "string" || !(await isActiveUser(env.DB, userId))) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
    switch (pathname) {
      case "/publish": {
        const result = await webPublish(request, env, userId);
        return jsonResponse(result.body, result.status);
      }
      case "/claim":
        return claimFor(userId, org, env);
      case "/yank": {
        if (!isPackageCoordinate(org, name) || typeof version !== "string") {
          return jsonResponse({ error: "not_found", detail: "no such version" }, 404);
        }
        const principal = { userId, tokenOrg: null, scopes: ["packages:modify"] };
        const result = await setYanked(principal, env, { org, name, version }, yanked);
        return jsonResponse(result.body, result.status);
      }
      default:
        return jsonResponse({ error: "not_found" }, 404);
    }
  },
};
