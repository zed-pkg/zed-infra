/** Uploading the pictures of orgs and packages, and showing them. */

import { cleanIcon, MAX_ICON_BYTES, MAX_ICON_SIDE, MIN_ICON_SIDE } from "../../shared/icon-image.js";
import { iconAt, setIcon } from "../../shared/icons.js";
import { isOrg, isPackageCoordinate } from "../../shared/package-segment.js";
import { escape, hidden, packageHref, problem, redirect } from "./pages.js";

/** The rest of the form is small. */
const MAX_FORM_BYTES = MAX_ICON_BYTES + 4096;
const RULES = `a square PNG, JPEG or WebP of ${MIN_ICON_SIDE} to ${MAX_ICON_SIDE} pixels and up to ${MAX_ICON_BYTES / 1024} kB`;
const REFUSALS = {
  not_an_image: `That is not a picture that we can read. Choose ${RULES}.`,
  animated: "The picture moves. Choose one that stands still.",
  not_square: "The picture is not square.",
  bad_size: `The picture has to be ${MIN_ICON_SIDE} to ${MAX_ICON_SIDE} pixels wide.`,
  too_large: `The file is too large. Choose ${RULES}.`,
  too_often: "The pictures of this organization changed very often today. Try again tomorrow.",
};

/** For owners only. `own` says whether there is an uploaded one, and `logo` is HTML. */
export function iconPart({ org, name }, logo, own) {
  const target = hidden({ org, ...(name && { name }) });
  return `<h2 id="icon">${name ? "Icon" : "Logo"}</h2><div class="person">${logo}<div>
     <form method="post" action="/icons" enctype="multipart/form-data">${target}
       <label>Picture <input type="file" name="file" accept="image/png,image/jpeg,image/webp" required></label><button>Save</button></form>
     ${own ? `<form method="post" action="/icons" enctype="multipart/form-data">${target}${hidden({ remove: "yes" })}<button>Remove</button></form>` : ""}
     <p class="note">Everybody sees it in the search. It has to be ${RULES}.
       Without one, ${name ? "the icon shows where the source and its mirrors are" : "the organization has the mark of zed, or its own logo if we know it"}.
       Use only a picture that is yours to use.</p></div></div>`;
}

export async function saveIcon({ request, env, user }) {
  const length = Number(request.headers.get("content-length") ?? NaN);
  const refuse = (error, back) => problem("The picture was not saved", REFUSALS[error], back, user);
  if (!(length <= MAX_FORM_BYTES)) return refuse("too_large", "/orgs");
  const form = await request.formData().catch(() => null);
  const [org, name, file] = ["org", "name", "file"].map((field) => form?.get(field) ?? null);
  const missing = () => problem("Not found", "It does not exist, or you are not an owner of its organization.", "/", user, 404);
  if (name === null ? !isOrg(org) : !isPackageCoordinate(org, name)) return missing();

  const back = name === null ? `/orgs/${org}` : packageHref(org, name);
  let icon = null;
  if (form.get("remove") !== "yes") {
    if (!(file instanceof File) || file.size === 0) return refuse("not_an_image", back);
    icon = cleanIcon(await file.arrayBuffer());
    if (icon.error) return refuse(icon.error, back);
  }
  const error = await setIcon(env.DB, user.id, { org, name }, icon);
  if (error === "not_found") return missing();
  return error ? refuse(error, back) : redirect(back);
}

/** An address names one picture for ever. It is kept for a day only, so that one we take down goes away. */
export async function showIcon({ env, params }) {
  const icon = await iconAt(env.DB, params.sha256);
  if (!icon) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  return new Response(icon.bytes, {
    headers: {
      "content-type": icon.type,
      "cache-control": "public, max-age=86400",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
      "x-content-type-options": "nosniff",
    },
  });
}
