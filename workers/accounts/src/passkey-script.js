/**
 * The script of the pages that use a passkey. It asks the browser for it and
 * puts the answer into the form. It is always the same text, so the content
 * security policy can name its hash; what it needs to know is in the form.
 */

import { createHash } from "node:crypto";

const TEXT = `(() => {
  const form = document.getElementById("passkey");
  const button = form.querySelector("button");
  const say = (text) => {
    const box = document.getElementById("passkey-problem");
    box.textContent = text;
    box.hidden = false;
  };
  const bytes = (text) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
  const text = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  if (!window.PublicKeyCredential) return say("This browser cannot use passkeys.");
  button.disabled = false;
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      const { add, ...options } = JSON.parse(form.dataset.options);
      options.challenge = bytes(options.challenge);
      const listed = (ids) => ids.map((id) => ({ type: "public-key", id: bytes(id) }));
      if (add) {
        options.user.id = bytes(options.user.id);
        options.excludeCredentials = listed(options.excludeCredentials);
      } else if (options.allowCredentials) options.allowCredentials = listed(options.allowCredentials);
      const made = await navigator.credentials[add ? "create" : "get"]({ publicKey: options });
      const { response } = made;
      const answer = { id: made.id, client: text(response.clientDataJSON) };
      if (add) {
        answer.data = text(response.getAuthenticatorData());
        answer.key = text(response.getPublicKey());
        answer.algorithm = response.getPublicKeyAlgorithm();
      } else {
        answer.data = text(response.authenticatorData);
        answer.signature = text(response.signature);
      }
      form.elements.answer.value = JSON.stringify(answer);
      form.submit();
    } catch (error) {
      button.disabled = false;
      say(error.name === "InvalidStateError" ? "This device has a passkey for your account already." : "The passkey was not used. Try again.");
    }
  });
})();`;

export const PASSKEY_SCRIPT = { text: TEXT, hash: `'sha256-${createHash("sha256").update(TEXT).digest("base64")}'` };
