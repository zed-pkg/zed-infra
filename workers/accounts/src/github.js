import { basic } from "./ask.js";

/** Asks as our OAuth app, which shows only public data and has its own quota. */
export const asOurApp = ({ GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret }) => ({
  accept: "application/vnd.github+json",
  authorization: basic(id, secret),
});

export const isAccount = (value) => Number.isSafeInteger(value?.id) && typeof value.login === "string";
