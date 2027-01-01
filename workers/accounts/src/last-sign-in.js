/**
 * "Last signed in here": the name and email address of the person, kept in the
 * local storage of their browser and nowhere else.
 *
 * The sign-in hands the script the details in a cookie that it removes at once.
 */

const WHO_COOKIE = "__Host-zpkg-who";
const WHO_SECONDS = 300;

/** Not HttpOnly, because the script reads it. It gives access to nothing. */
export const whoCookie = ({ login, email, provider }) =>
  `${WHO_COOKIE}=${encodeURIComponent(JSON.stringify({ name: login, email: (email ?? "").slice(0, 254), with: provider }))}; Path=/; Max-Age=${WHO_SECONDS}; Secure; SameSite=Lax`;

export const LAST_SIGN_IN_SCRIPT = `(() => {
  try {
    const key = "zpkg-last-sign-in", cookie = "${WHO_COOKIE}=";
    const given = document.cookie.split("; ").find((part) => part.startsWith(cookie));
    if (given) {
      localStorage.setItem(key, decodeURIComponent(given.slice(cookie.length)));
      document.cookie = cookie + "; Path=/; Max-Age=0; Secure; SameSite=Lax";
    }
    const box = document.getElementById("last-sign-in");
    const last = box && JSON.parse(localStorage.getItem(key));
    if (!last) return;
    document.getElementById("last-name").textContent = last.name;
    document.getElementById("last-email").textContent = last.email;
    const used = [...document.querySelectorAll("[data-with]")].find((button) => button.dataset.with === last.with);
    if (used) used.classList.add("used");
    document.getElementById("forget").addEventListener("click", () => {
      localStorage.removeItem(key);
      box.hidden = true;
      if (used) used.classList.remove("used");
    });
    box.hidden = false;
  } catch {}
})();`;

/** Hidden until the script finds somebody to show. */
export const LAST_SIGN_IN = `<div id="last-sign-in" class="notice" hidden><p>Last signed in here: <strong id="last-name"></strong><br><span id="last-email"></span></p>
  <p><button type="button" id="forget">Forget me on this browser</button></p></div>`;
