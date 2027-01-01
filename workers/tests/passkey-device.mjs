import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

const KINDS = {
  [-7]: ["ec", { namedCurve: "P-256" }, "sha256"],
  [-8]: ["ed25519", {}, null],
  [-257]: ["rsa", { modulusLength: 2048 }, "sha256"],
};
const text = (bytes) => Buffer.from(bytes).toString("base64url");

/** Stands in for a phone or laptop with a passkey, and the browser in front of it. */
export function device({ algorithm = -7, origin = "https://app.zpkg.net", host = "app.zpkg.net" } = {}) {
  const [kind, options, digest] = KINDS[algorithm];
  const { publicKey, privateKey } = generateKeyPairSync(kind, options);
  const id = randomBytes(32);
  let counter = 0;
  const data = (flags, rest = []) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from([flags]), count, ...rest]);
  };
  const client = (type, challenge, more) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...more }));
  return {
    id: text(id),
    setCounter: (to) => (counter = to),
    make: (challenge, { flags = 0x45, ...more } = {}) => ({
      id: text(id),
      client: text(client("webauthn.create", challenge, more)),
      data: text(data(flags, [Buffer.alloc(16), Buffer.from([0, id.length]), id, Buffer.from("cose key")])),
      key: text(publicKey.export({ type: "spki", format: "der" })),
      algorithm,
    }),
    use: (challenge, { flags = 0x05, ...more } = {}) => {
      const [said, signed] = [client("webauthn.get", challenge, more), data(flags)];
      const message = Buffer.concat([signed, createHash("sha256").update(said).digest()]);
      return { id: text(id), client: text(said), data: text(signed), signature: text(sign(digest, message, privateKey)) };
    },
  };
}
