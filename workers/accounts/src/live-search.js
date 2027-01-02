/**
 * Search that answers while people type, and lists that go on when they scroll.
 *
 * The server writes every row. The script asks for the same page that the form
 * and the links lead to, and takes `#results` out of it, so without the script
 * everything still works.
 *
 * What matches the text is there in a moment, and what is similar in meaning
 * takes a model and up to some seconds. So the script asks twice, and shows the
 * matches of the text until the whole answer is there. The whole answer starts
 * with the same rows, so nothing moves while people read. When the model does
 * not answer, the page says so in `#partial`, and the next search asks again.
 *
 * Only the lists have it, and only they may connect to this site. The feed of
 * releases has no search.
 */

import { createHash } from "node:crypto";

const PAUSE_MS = 250;
/** One or two letters mean nothing yet, and people type them on the way to a word. */
export const MIN_MEANING_LENGTH = 3;
/** How long a page that was loaded is shown again without asking for it. */
const KEPT_MS = 60_000;

const TEXT = `(() => {
  const form = document.getElementById("search"), box = form?.elements.q, status = document.getElementById("search-status");
  const kept = new Map();
  let results = document.getElementById("results"), shown = box?.defaultValue.trim() ?? "";
  let running = new AbortController(), timer, loading;

  const addressOf = (query) => form.getAttribute("action") + (query && "?" + new URLSearchParams({ q: query }));
  const failure = (error) => error.message === "429" ? "Too many requests. Try again in a minute." : "That did not work. Try again.";

  const load = async (address, signal) => {
    let html = kept.get(address);
    if (html === undefined) {
      const response = await fetch(address, { signal });
      if (!response.ok) throw new Error(String(response.status));
      html = await response.text();
      kept.set(address, html);
      setTimeout(() => kept.delete(address), ${KEPT_MS});
    }
    const found = new DOMParser().parseFromString(html, "text/html").getElementById("results");
    if (!found) throw new Error("no results");
    if (found.querySelector("#partial")) kept.delete(address);
    return found;
  };

  /** Puts \`found\` in place of the results, and leaves the keyboard on the same link. */
  const show = (found) => {
    const at = results.contains(document.activeElement) && document.activeElement.getAttribute("href");
    results.replaceWith(found);
    results = found;
    if (at) [...results.querySelectorAll("a")].find((link) => link.getAttribute("href") === at)?.focus({ preventScroll: true });
  };

  /** How many a search has found so far. */
  const count = () => shown && results.querySelectorAll("tbody tr").length + (results.querySelector("#more") ? "+" : "") + " found";

  const settle = (text) => {
    status.textContent = text;
    results.removeAttribute("aria-busy");
    watch();
  };

  const search = async () => {
    clearTimeout(timer);
    running.abort();
    running = new AbortController();
    const { signal } = running, query = box.value.trim();
    if (query === shown && !results.querySelector("#partial")) return settle("");
    const address = addressOf(query);
    status.textContent = "Searching\\u2026";
    results.setAttribute("aria-busy", "true");
    if (query.length >= ${MIN_MEANING_LENGTH} && !kept.has(address)) {
      const all = running;
      load(address + "&by=text", signal).then((found) => {
        if (signal.aborted || all.done || !found.querySelector("tbody tr")) return;
        found.setAttribute("aria-busy", "true");
        show(found);
        shown = null;
      }).catch(() => {});
    }
    try {
      const found = await load(address, signal);
      if (signal.aborted) return;
      running.done = true;
      show(found);
      shown = query;
      history.replaceState(null, "", address);
      settle(count());
    } catch (error) {
      if (signal.aborted) return;
      running.done = true;
      settle(failure(error));
    }
  };

  const more = async () => {
    const link = results.querySelector("#more a"), { signal } = running;
    // While a search runs, this is still the old list. \`settle\` watches again.
    if (!link || loading === link || results.hasAttribute("aria-busy")) return;
    loading = link;
    try {
      const next = await load(link.getAttribute("href"), signal);
      if (signal.aborted) return;
      const hrefOf = (row) => row.querySelector("a").getAttribute("href");
      const known = new Set([...results.querySelectorAll("tbody tr")].map(hrefOf));
      results.querySelector("tbody").append(...[...next.querySelectorAll("tbody tr")].filter((row) => !row.closest("#end") && !known.has(hrefOf(row))));
      const rest = next.querySelector("#more"), here = results.querySelector("#more"), end = next.querySelector("#end");
      if (rest) here.replaceWith(rest); else here.remove();
      if (end) results.append(end);
      settle(count());
    } catch (error) {
      if (!signal.aborted) status.textContent = failure(error);
    } finally {
      if (loading === link) loading = undefined;
    }
  };

  const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) more(); }, { rootMargin: "600px" });
  const watch = () => {
    observer.disconnect();
    const end = results.querySelector("#more");
    if (end) observer.observe(end);
  };

  watch();
  if (!form) return;
  box.addEventListener("input", () => {
    clearTimeout(timer);
    if (box.value.trim() === "") search(); else timer = setTimeout(search, ${PAUSE_MS});
  });
  form.addEventListener("submit", (event) => { event.preventDefault(); search(); });
  addEventListener("pageshow", () => { if (box.value.trim() !== shown) search(); });
})();`;

export const SEARCH_SCRIPT = { text: TEXT, hash: `'sha256-${createHash("sha256").update(TEXT).digest("base64")}'`, connects: true };
