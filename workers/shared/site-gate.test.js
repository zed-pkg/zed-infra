import test from "node:test";
import assert from "node:assert/strict";
import site from "../accounts/src/index.js";

test("website rejects before session, form and provider I/O", async () => {
  const stop = { limit: async () => ({ success: false }) };
  const PUBLIC_URL = "https://app.zpkg.net";
  for (const [path, method, budget] of [
    ["/packages", "GET", "PAGE_LIMIT"],
    ["/missing", "GET", "PAGE_LIMIT"],
    ["/login?with=github", "GET", "LOGIN_LIMIT"],
    ["/passkey", "POST", "LOGIN_LIMIT"],
    ["/cli/allow", "POST", "SENSITIVE_LIMIT"],
    ["/callback", "GET", "LOGIN_LIMIT"],
    ["/signup", "POST", "SIGNUP_LIMIT"],
    ["/account/emails/confirm", "POST", "VERIFY_LIMIT"],
    ["/keys", "POST", "SENSITIVE_LIMIT"],
    ["/keys/end", "POST", "SENSITIVE_LIMIT"],
    ["/verify", "POST", "VERIFY_LIMIT"],
    ["/account/emails", "POST", "MAIL_LIMIT"],
  ]) {
    const request = new Request(PUBLIC_URL + path, {
      method, headers: { origin: PUBLIC_URL, "cf-connecting-ip": "192.0.2.1" },
    });
    const env = { PUBLIC_URL, [budget]: stop, get DB() { assert.fail("accessed DB"); } };
    const result = await site.fetch(request, env);
    assert.equal(result.status, 429, path);
  }
});
