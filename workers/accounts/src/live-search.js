/**
 * Search that answers while people type, and lists that go on when they scroll.
 *
 * The server writes every row. The script asks for the same page that the form
 * and the links lead to, and takes `#results` out of it, so without the script
 * everything still works. Only the two pages with a search have it, and only
 * they may connect to this site.
 */

import { createHash } from "node:crypto";

const PAUSE_MS = 250;
/** How long a page that was loaded is shown again without asking for it. */
const KEPT_MS = 60_000;

const TEXT = `(() => {
  const form = document.getElementById("search"), box = form.elements.q, status = document.getElementById("search-status");
  const kept = new Map();
  let results = document.getElementById("results"), shown = box.defaultValue.trim();
  let running = new AbortController(), timer, loading;

  const addressOf = (query) => form.getAttribute("action") + (query && "?" + new URLSearchParams({ q: query }));
  const failure = (error) => error.message === "429" ? "Too many searches. Try again in a minute." : "That did not work. Try again.";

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
    return found;
  };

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
    if (query === shown) return settle("");
    status.textContent = "Searching\\u2026";
    results.setAttribute("aria-busy", "true");
    try {
      const found = await load(addressOf(query), signal);
      if (signal.aborted) return;
      results.replaceWith(found);
      results = found;
      shown = query;
      history.replaceState(null, "", addressOf(query));
      settle(query && results.querySelectorAll("tbody tr").length + " found");
    } catch (error) {
      if (!signal.aborted) settle(failure(error));
    }
  };

  const more = async () => {
    const link = results.querySelector("#more a"), { signal } = running;
    if (!link || loading === link) return;
    loading = link;
    try {
      const next = await load(link.getAttribute("href"), signal);
      if (signal.aborted) return;
      const hrefOf = (row) => row.querySelector("a").getAttribute("href");
      const known = new Set([...results.querySelectorAll("tbody tr")].map(hrefOf));
      results.querySelector("tbody").append(...[...next.querySelectorAll("tbody tr")].filter((row) => !known.has(hrefOf(row))));
      const rest = next.querySelector("#more"), here = results.querySelector("#more");
      if (rest) here.replaceWith(rest); else here.remove();
      settle("");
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

  box.addEventListener("input", () => {
    clearTimeout(timer);
    if (box.value.trim() === "") search(); else timer = setTimeout(search, ${PAUSE_MS});
  });
  form.addEventListener("submit", (event) => { event.preventDefault(); search(); });
  addEventListener("pageshow", () => { if (box.value.trim() !== shown) search(); });
  watch();
})();`;

export const SEARCH_SCRIPT = { text: TEXT, hash: `'sha256-${createHash("sha256").update(TEXT).digest("base64")}'`, connects: true };
