/**
 * What shows that the next page loads: a bar at the top, and the mark of zpkg,
 * whose Z turns over in half turns while its two parts slide apart and snap
 * together again. A Z looks the same upside down, so each half turn ends on the
 * mark.
 *
 * The page that somebody leaves writes the time of the start to the session
 * storage. The next page goes on from there, ends the turn, fills the bar and
 * fades both out.
 *
 * `beforeunload` tells of every way to leave, also a refresh and a form that a
 * script sends. Safari on iPhones does not send it, so clicks and forms count
 * too. Without the script there is neither, and a page that comes at once shows
 * nothing.
 */

/** Nothing shows before this. */
const WAIT_MS = 150;
const HALF_TURN_MS = 800;
const FADE_MS = 200;
/** A download, or a stopped load, never brings a new page. A form can upload for long. */
const LINK_MS = 15_000;
const FORM_MS = 120_000;
/** Somebody who was at another site for longer, such as GitHub, saw no mark that could go on. */
const GOES_ON_MS = 10_000;
const KEY = "zpkg-loading";

/** The shapes of the mark in site-icon.js, with the Z in parts that move. */
export const LOADING = `<div id="loading" aria-hidden="true" hidden><i></i><svg width="72" height="72" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#0A0A0B"/><g><path d="M28 30h72v16L44 82H28L84 46H28z" fill="#FF7A1A"/><path d="M28 82h72v16H28z" fill="#8FD3F4"/></g></svg></div>`;

const turn = `${2 * HALF_TURN_MS}ms var(--from,${WAIT_MS}ms) infinite both`;
export const LOADING_STYLE = `#loading{position:fixed;inset:0;z-index:9;pointer-events:none;animation:loading-in ${FADE_MS}ms ${WAIT_MS}ms both}
#loading.ends{animation:loading-in ${FADE_MS}ms var(--end) reverse both}
#loading svg{position:absolute;top:40%;left:50%;margin:-36px;border-radius:16px;box-shadow:0 4px 24px #0006}
#loading i{position:absolute;inset:0 0 auto;height:4px;background:linear-gradient(90deg,#FF7A1A,#8FD3F4);transform-origin:0 0;animation:loading-bar 12s cubic-bezier(.1,.7,.1,1) var(--from,${WAIT_MS}ms) both}
#loading.ends i{animation:loading-bar 12s cubic-bezier(.1,.7,.1,1) var(--from) both,loading-full var(--end) ease-in both}
#loading g{transform-origin:64px 64px;animation:loading-turn ${turn}}#loading path{animation:loading-up ${turn}}#loading path+path{animation-name:loading-down}
@keyframes loading-in{from{opacity:0}to{opacity:1}}
@keyframes loading-bar{from{transform:scaleX(0)}to{transform:scaleX(.95)}}
@keyframes loading-full{to{transform:none}}
@keyframes loading-turn{0%{transform:none;animation-timing-function:cubic-bezier(.6,0,.2,1)}42%,50%{transform:rotate(180deg);animation-timing-function:cubic-bezier(.6,0,.2,1)}92%,100%{transform:rotate(360deg)}}
@keyframes loading-up{0%,42%,50%,92%,100%{transform:none}18%,68%{transform:translateY(-9px)}}
@keyframes loading-down{0%,42%,50%,92%,100%{transform:none}18%,68%{transform:translateY(9px)}}
@media (prefers-reduced-motion:reduce){#loading g,#loading path{animation:none}}`;

export const LOADING_SCRIPT = `(() => {
  const mark = document.getElementById("loading");
  let timer, quiet = 0;
  const keep = (text) => { try { const old = sessionStorage.getItem("${KEY}"); if (text) sessionStorage.setItem("${KEY}", text); else sessionStorage.removeItem("${KEY}"); return old; } catch {} };
  const stop = () => { clearTimeout(timer); keep(); mark.hidden = true; mark.className = ""; mark.removeAttribute("style"); };
  const start = (ms) => {
    stop();
    keep(String(Date.now()));
    mark.hidden = false;
    timer = setTimeout(stop, ms);
  };
  // The page before this one was showing the mark.
  const shown = Date.now() - Number(keep()) - ${WAIT_MS};
  if (shown > 0 && shown < ${GOES_ON_MS}) {
    const end = ${HALF_TURN_MS} - shown % ${HALF_TURN_MS};
    mark.style.setProperty("--from", -shown + "ms");
    mark.style.setProperty("--end", end + "ms");
    mark.className = "ends";
    mark.hidden = false;
    timer = setTimeout(stop, end + ${FADE_MS});
  }
  const here = (target) => !target || target === "_self";
  addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href]");
    if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const inPage = link.hash && link.href.split("#")[0] === location.href.split("#")[0];
    if (here(link.target) && !link.hasAttribute("download") && link.protocol.startsWith("http") && !inPage) start(${LINK_MS});
    // Chrome sends "beforeunload" for a mail address too, although the page stays.
    else quiet = Date.now() + 1000;
  });
  addEventListener("submit", (event) => {
    if (!event.defaultPrevented && here(event.target.getAttribute("target"))) start(${FORM_MS});
  });
  addEventListener("beforeunload", () => { if (Date.now() > quiet && (mark.hidden || mark.className)) start(${LINK_MS}); });
  // The browser brought back this very page, with its mark.
  addEventListener("pageshow", (event) => { if (event.persisted) stop(); });
})();`;
