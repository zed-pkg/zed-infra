import assert from "node:assert/strict";
import test from "node:test";

import { device } from "../tests/passkey-device.mjs";
import { ALGORITHMS, challengeIn, checkSignature, fromBase64Url, newCredential, toBase64Url } from "./webauthn.js";

const SITE = { origin: "https://app.zpkg.net", host: "app.zpkg.net" };
const change = (text, at) => {
  const bytes = fromBase64Url(text);
  bytes[at] ^= 1;
  return toBase64Url(bytes);
};

test("a passkey of every kind is added and signs", async () => {
  for (const algorithm of ALGORITHMS) {
    // An ECDSA signature can have shorter numbers in it, so each kind signs often.
    const one = device({ algorithm });
    const made = await newCredential(one.make("x"), SITE);
    assert.equal(made.id, one.id);
    for (let n = 0; n < (algorithm === -7 ? 600 : 3); n += 1) assert.deepEqual(await checkSignature(one.use(`c${n}`), made, SITE), { counter: 0 });
  }
});

test("a signature counts only for what the device signed", async () => {
  for (const algorithm of ALGORITHMS) {
    const [one, other] = [device({ algorithm }), device({ algorithm })];
    const key = await newCredential(one.make("x"), SITE);
    const good = one.use("c");
    for (const bad of [
      { ...good, client: one.use("d").client },
      { ...good, data: change(good.data, 36) },
      { ...good, signature: change(good.signature, 20) },
      { ...good, signature: "" },
      { ...good, signature: "MAA" },
      other.use("c"),
      one.use("c", { flags: 0x01 }),
      one.use("c", { flags: 0x04 }),
      device({ algorithm, host: "evil.test" }).use("c"),
      {},
      null,
    ]) assert.equal(await checkSignature(bad, key, SITE), null, JSON.stringify(bad)?.slice(0, 60));
  }
});

test("a new passkey has to be complete, and from this site", async () => {
  const one = device();
  const good = one.make("x");
  for (const bad of [
    null,
    { ...good, id: "AAAA" },
    { ...good, key: "AAAA" },
    { ...good, algorithm: -257 },
    { ...good, algorithm: -1 },
    { ...good, algorithm: "__proto__" },
    { ...good, data: good.data.slice(0, 60) },
    one.make("x", { flags: 0x05 }),
    one.make("x", { flags: 0x41 }),
    device({ host: "zpkg.net" }).make("x"),
  ]) assert.equal(await newCredential(bad, SITE), null);
});

test("the browser has to name our site, and what it was for", () => {
  const one = device();
  const get = { type: "webauthn.get", origin: SITE.origin };
  assert.equal(challengeIn(one.use("c").client, get), "c");
  assert.equal(challengeIn(one.make("c").client, get), null);
  assert.equal(challengeIn(one.use("c", { crossOrigin: true }).client, get), null);
  assert.equal(challengeIn(device({ origin: "https://app.zpkg.net.evil.test" }).use("c").client, get), null);
  for (const text of [undefined, "", "!", toBase64Url(new TextEncoder().encode("null")), "AAAA"]) assert.equal(challengeIn(text, get), null);
});
