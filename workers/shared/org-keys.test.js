import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

import { decodeBase58, signatureProblem, signedBytes } from "./org-keys.js";

// `zed` has the same file and has to make the same bytes and signatures.
const { seed, cases } = JSON.parse(readFileSync(new URL("./signed-versions-v1.json", import.meta.url), "utf8"));
const privateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed, "hex")]),
  format: "der",
  type: "pkcs8",
});

const levelsOf = ({ project, name }) => ({ ...(project && { project }), name });
const metaOf = (one, signatures) => ({ ...one.meta, manifest: { package: { version: one.version } }, signatures });

test("the signed bytes and signatures are those of zed", async () => {
  for (const one of cases) {
    const meta = metaOf(one, [one.signature]);
    const bytes = signedBytes(one.org, levelsOf(one), meta);
    assert.equal(new TextDecoder().decode(bytes), one.signed, one.what);
    assert.deepEqual(Buffer.from(decodeBase58(one.signature.signature_multibase, 64)), sign(null, bytes, privateKey), one.what);
    assert.equal(await signatureProblem([one.key], one.org, levelsOf(one), meta), null, one.what);
  }
});

test("an upload without a good signature of an active key is refused", async () => {
  const [one] = cases;
  const check = async (keys, signatures, change = {}) =>
    (await signatureProblem(keys, one.org, levelsOf(one), { ...metaOf(one, signatures), ...change }))?.error ?? null;
  const good = one.signature;
  const other = { ...one.key, key_id: "other", public_key_multibase: "z6MkiTBz1ymuepAQ4HEHYSF1H8quG5GLVVQR3djdX3mDooWp".replace(/^z6Mk/, "z") };

  assert.equal(await check([], []), null, "an org without a key");
  assert.equal(await check([{ ...one.key, state: "retired" }], []), null, "an org that stopped signing");
  assert.equal(await check([one.key], [good]), null);
  for (const nothing of [[], undefined, null, "signed"]) assert.equal(await check([one.key], nothing), "signature_required");
  assert.equal(await check([one.key], [{ ...good, key_id: "nobody" }]), "invalid_signature");
  assert.equal(await check([one.key], [{ ...good, algorithm: "none" }]), "invalid_signature");
  assert.equal(await check([one.key], [good, { ...good, key_id: "nobody" }]), "invalid_signature", "each one has to be good");
  assert.equal(await check([one.key], [null]), "invalid_signature");
  assert.equal(await check([one.key], Array(6).fill(good)), "invalid_signature");
  for (const state of ["retired", "revoked"]) {
    assert.equal(await check([{ ...one.key, state }, other], [good]), "invalid_signature", state);
  }
  for (const text of ["", "z", "z0", `${good.signature_multibase}1`, good.signature_multibase.slice(0, -1), 5, "z".repeat(5000)]) {
    assert.equal(await check([one.key], [{ ...good, signature_multibase: text }]), "invalid_signature", String(text).slice(0, 20));
  }
  const changes = { sha256: "0".repeat(64), size: 1, format: "zip", vcs_tag: "v2", vcs_commit: "x", published_at: "2026-12-29T10:00:01Z", mirrors: [{ kind: "directory" }] };
  for (const [field, value] of Object.entries(changes)) {
    assert.equal(await check([one.key], [good], { [field]: value }), "invalid_signature", `another ${field}`);
  }
  const elsewhere = await signatureProblem([one.key], "other-org", levelsOf(one), metaOf(one, [good]));
  assert.equal(elsewhere.error, "invalid_signature", "another org");
});

test("base58 takes only the exact number of bytes", () => {
  assert.deepEqual([...decodeBase58("z112", 3)], [0, 0, 1]);
  assert.equal(decodeBase58("z112", 2), null);
  assert.equal(decodeBase58("112", 3), null);
  assert.equal(decodeBase58("z11l", 3), null);
});
