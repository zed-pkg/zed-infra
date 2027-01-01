/**
 * Checking what a passkey signed (W3C Web Authentication, sections 7.1 and 7.2).
 *
 * We do not ask which make of device it is ("attestation"), so the browser can
 * tell us the public key by itself. Somebody who sends another one only locks
 * themselves out.
 */

/** COSE numbers, in the order that we prefer: ES256, EdDSA and RS256. */
export const ALGORITHMS = [-7, -8, -257];
const KEYS = {
  [-7]: [{ name: "ECDSA", namedCurve: "P-256" }, { name: "ECDSA", hash: "SHA-256" }],
  [-8]: [{ name: "Ed25519" }, { name: "Ed25519" }],
  [-257]: [{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, { name: "RSASSA-PKCS1-v1_5" }],
};
const PRESENT = 1;
const VERIFIED = 4;
const HAS_KEY = 64;
/** The hash of the site, the flags and the counter. */
const FIXED_BYTES = 37;
const MAX_ID_BYTES = 1023;

export function toBase64Url(bytes) {
  const text = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** Null when it is not base64url. */
export function fromBase64Url(text) {
  if (typeof text !== "string" || !/^[\w-]+$/.test(text)) return null;
  try {
    return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const same = (a, b) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** What the browser says it asked the device: its challenge, or null when that was for another site or purpose. */
export function challengeIn(clientData, { type, origin }) {
  const bytes = fromBase64Url(clientData);
  try {
    const said = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return said.type === type && said.origin === origin && said.crossOrigin !== true && typeof said.challenge === "string" ? said.challenge : null;
  } catch {
    return null;
  }
}

/** `{ counter, flags, bytes }` when the device checked who the person is, for this site. Otherwise null. */
async function deviceData(text, host) {
  const bytes = fromBase64Url(text);
  if (!bytes || bytes.length < FIXED_BYTES) return null;
  const flags = bytes[32];
  if (!same(bytes.slice(0, 32), await sha256(new TextEncoder().encode(host)))) return null;
  if (!(flags & PRESENT) || !(flags & VERIFIED)) return null;
  return { bytes, flags, counter: new DataView(bytes.buffer).getUint32(33) };
}

const importKey = (publicKey, algorithm) =>
  crypto.subtle.importKey("spki", publicKey, KEYS[algorithm][0], false, ["verify"]).catch(() => null);

/** `{ id, publicKey, algorithm, counter }` of a new passkey, or null. `answer` is from `passkey-script.js`. */
export async function newCredential(answer, { host }) {
  const data = await deviceData(answer?.data, host);
  const publicKey = fromBase64Url(answer?.key);
  if (!data || !(data.flags & HAS_KEY) || !publicKey || !ALGORITHMS.includes(answer.algorithm)) return null;
  // After the fixed part: 16 bytes for the make of the device, and the length of the id.
  const at = FIXED_BYTES + 18;
  if (data.bytes.length < at) return null;
  const length = new DataView(data.bytes.buffer).getUint16(at - 2);
  const id = data.bytes.slice(at, at + length);
  if (length === 0 || length > MAX_ID_BYTES || id.length !== length || toBase64Url(id) !== answer.id) return null;
  if (!(await importKey(publicKey, answer.algorithm))) return null;
  return { id: answer.id, publicKey: answer.key, algorithm: answer.algorithm, counter: data.counter };
}

/** `{ counter }` when this passkey signed `answer`, or null. */
export async function checkSignature(answer, { publicKey, algorithm }, { host }) {
  const [data, client, signature] = [await deviceData(answer?.data, host), fromBase64Url(answer?.client), fromBase64Url(answer?.signature)];
  if (!data || !client || !signature) return null;
  const key = await importKey(fromBase64Url(publicKey), algorithm);
  const raw = algorithm === -7 ? fromDer(signature) : signature;
  if (!key || !raw) return null;
  const signed = new Uint8Array([...data.bytes, ...(await sha256(client))]);
  return (await crypto.subtle.verify(KEYS[algorithm][1], key, raw, signed)) ? { counter: data.counter } : null;
}

/** An ECDSA signature as Web Crypto wants it: two numbers of 32 bytes, without the DER around them. */
function fromDer(der) {
  const numbers = [];
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  for (let at = 2; at < der.length; ) {
    const length = der[at + 1];
    const number = der.slice(at + 2, at + 2 + length);
    if (der[at] !== 2 || !length || number.length !== length) return null;
    const digits = number.slice(number.findIndex((byte) => byte !== 0));
    if (digits.length > 32) return null;
    numbers.push(...new Uint8Array(32 - digits.length), ...digits);
    at += 2 + length;
  }
  return numbers.length === 64 ? new Uint8Array(numbers) : null;
}
