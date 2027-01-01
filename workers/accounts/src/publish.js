/**
 * Publishing from a browser. The registry Worker reads the upload, because
 * this one cannot write packages: the form goes there as it came in.
 */

import { accountOverview } from "../../shared/registry-db.js";
import { packageHref, problem, redirect } from "./pages.js";
import { MAX_FILE_BYTES, publishPage, SOURCES } from "./publish-pages.js";

/** Room for the other fields of the form. */
const MAX_BODY_BYTES = MAX_FILE_BYTES + 64 * 1024;

export async function publishForm({ env, url, user }) {
  const { orgs } = await accountOverview(env.DB, user.id);
  const from = url.searchParams.get("from");
  return publishPage(user, orgs, Object.hasOwn(SOURCES, from ?? "") ? from : "file", url.searchParams.get("org"));
}

export async function sendToRegistry({ request, env, user }) {
  const length = Number(request.headers.get("content-length") ?? NaN);
  if (!(length <= MAX_BODY_BYTES)) {
    return problem("The file is too large", "Files of up to 10 MB can be published here. Use `zed publish` for larger ones.", "/publish", user, 413);
  }
  const response = await env.REGISTRY.fetch("https://registry.zpkg.net/publish", {
    method: "POST",
    headers: { "content-type": request.headers.get("content-type") ?? "", "x-zpkg-user": user.id },
    body: request.body,
  });
  const body = await response.json();
  if (response.status === 201) {
    return redirect(packageHref(body.org, body.project ? `${body.project}.${body.name}` : body.name));
  }
  return problem("Nothing was published", body.detail ?? "Try again shortly.", "/publish", user, response.status);
}
