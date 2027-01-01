import assert from "node:assert/strict";
import test from "node:test";

import { base32, codeAt, forApp, newSecret, openSecret, stepOf } from "./second-factor.js";

const KEY = Buffer.alloc(32, 1).toString("base64");

test("the codes are those of RFC 6238, appendix B", async () => {
  const secret = new TextEncoder().encode("12345678901234567890");
  for (const [seconds, code] of [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]]) {
    assert.equal(await codeAt(secret, Math.floor(seconds / 30)), code);
  }
});

test("base32 is that of RFC 4648, without padding", () => {
  const expected = ["", "my", "mzxq", "mzxw6", "mzxw6yq", "mzxw6ytb", "mzxw6ytboi"];
  expected.forEach((text, length) => assert.equal(base32(new TextEncoder().encode("foobar".slice(0, length))), text));
});

test("a code counts for 30 seconds before and after its own, and with a space", async () => {
  const sealed = await newSecret(KEY);
  const code = await codeAt(await openSecret(KEY, sealed), 100);
  for (const [now, step] of [[2969, null], [2970, 100], [3000, 100], [3059, 100], [3060, null]]) assert.equal(await stepOf(KEY, sealed, code, now), step, now);
  assert.equal(await stepOf(KEY, sealed, `${code.slice(0, 3)} ${code.slice(3)}`, 3000), 100);
  for (const typed of [null, "", "12345", `${code}0`]) assert.equal(await stepOf(KEY, sealed, typed, 3000), null);
});

test("a secret opens only with its key, and a bad key is refused", async () => {
  const sealed = await newSecret(KEY);
  assert.equal((await openSecret(KEY, sealed)).length, 20);
  await assert.rejects(openSecret(Buffer.alloc(32, 2).toString("base64"), sealed));
  for (const key of [undefined, "", btoa("short")]) await assert.rejects(newSecret(key), /TOTP_KEY must be 32 bytes/);
});

test("the app gets the address it expects, whatever the account is called", async () => {
  const { text, address } = await forApp(KEY, await newSecret(KEY), 'a&b: "x" 2');
  assert.match(text, /^[A-Z2-7]{32}$/);
  assert.equal(address, `otpauth://totp/zpkg:a%26b%3A%20%22x%22%202?secret=${text}&issuer=zpkg`);
});
