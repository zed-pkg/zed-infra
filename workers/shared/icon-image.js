/**
 * Checks a picture that somebody uploads, without decoding it.
 *
 * Only the parts that make up the picture are kept. So nothing else comes
 * along, such as where a photo was taken, a script or a second file, and a
 * moving PNG stands still. SVG is not taken, because it can hold scripts.
 */

import { Buffer } from "node:buffer";

export const MAX_ICON_BYTES = 100 * 1024;
export const MIN_ICON_SIDE = 32;
export const MAX_ICON_SIDE = 1024;

const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_PARTS = new Set(["IHDR", "PLTE", "tRNS", "gAMA", "cHRM", "sRGB", "IDAT", "IEND"]);

/** `{ type, bytes }`, or `{ error }`: "not_an_image", "animated", "not_square", "bad_size" or "too_large". */
export function cleanIcon(input) {
  const file = Buffer.from(input);
  let picture;
  try {
    picture = file.subarray(0, 8).equals(PNG) ? png(file) : file.readUInt16BE(0) === 0xffd8 ? jpeg(file) : webp(file);
  } catch (error) {
    // Reading past the end: the file is cut off.
    if (!(error instanceof RangeError)) throw error;
  }
  if (!picture) return { error: "not_an_image" };
  const { type, width, height, parts, animated } = picture;
  if (animated) return { error: "animated" };
  if (width !== height) return { error: "not_square" };
  if (width < MIN_ICON_SIDE || width > MAX_ICON_SIDE) return { error: "bad_size" };
  const bytes = Buffer.concat(parts);
  return bytes.length > MAX_ICON_BYTES ? { error: "too_large" } : { type, bytes };
}

/** `length` bytes, all of which are there. */
function slice(file, start, length) {
  if (start + length > file.length) throw new RangeError("cut off");
  return file.subarray(start, start + length);
}

function png(file) {
  const parts = [PNG];
  const names = [];
  for (let at = PNG.length; names.at(-1) !== "IEND"; ) {
    const length = file.readUInt32BE(at);
    const chunk = slice(file, at, length + 12);
    const name = chunk.toString("latin1", 4, 8);
    names.push(name);
    if (PNG_PARTS.has(name)) parts.push(chunk);
    at += chunk.length;
  }
  if (names[0] !== "IHDR" || !names.includes("IDAT")) return null;
  return { type: "image/png", width: file.readUInt32BE(16), height: file.readUInt32BE(20), parts };
}

function jpeg(file) {
  const parts = [file.subarray(0, 2)];
  let size = null;
  let scanned = false;
  for (let at = 2; ; ) {
    if (file.readUInt8(at) !== 0xff) return null;
    const marker = file.readUInt8(at + 1);
    if (marker === 0xd9) {
      parts.push(slice(file, at, 2));
      return size && scanned ? { type: "image/jpeg", ...size, parts } : null;
    }
    let end = at + 2 + file.readUInt16BE(at + 2);
    // Start of a frame, but not the tables DHT, JPG and DAC among these numbers.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size) return null;
      size = { height: file.readUInt16BE(at + 5), width: file.readUInt16BE(at + 7) };
    }
    if (marker === 0xda) {
      scanned = true;
      // The picture itself goes on to the next marker. FF 00 and FF D0 to D7 belong to it.
      while (!(file.readUInt8(end) === 0xff && file.readUInt8(end + 1) !== 0 && (file[end + 1] & 0xf8) !== 0xd0)) end += 1;
    }
    // Comments and what programs add, except for JFIF and Adobe's note on the colours.
    const extra = marker === 0xfe || (marker >= 0xe1 && marker <= 0xef && marker !== 0xee);
    const segment = slice(file, at, end - at);
    if (!extra) parts.push(segment);
    at = end;
  }
}

function webp(file) {
  if (file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 8, 12) !== "WEBP") return null;
  const parts = [];
  const end = Math.min(file.length, file.readUInt32LE(4) + 8);
  let canvas = null;
  let size = null;
  for (let at = 12; at < end; ) {
    const length = file.readUInt32LE(at + 4);
    const name = file.toString("latin1", at, at + 4);
    const chunk = Buffer.from(slice(file, at, 8 + length));
    const body = chunk.subarray(8);
    if (name === "ANIM" || name === "ANMF") return { animated: true };
    if (name === "VP8X") {
      canvas = { width: body.readUIntLE(4, 3) + 1, height: body.readUIntLE(7, 3) + 1 };
      // Of its flags, only the one for transparency is still true.
      body[0] &= 0x10;
    } else if (name === "VP8 ") {
      if (body.readUIntBE(3, 3) !== 0x9d012a) return null;
      size = { width: body.readUInt16LE(6) & 0x3fff, height: body.readUInt16LE(8) & 0x3fff };
    } else if (name === "VP8L") {
      if (body.readUInt8(0) !== 0x2f) return null;
      const bits = body.readUInt32LE(1);
      size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (["VP8X", "ALPH", "VP8 ", "VP8L"].includes(name)) parts.push(chunk, Buffer.alloc(length % 2));
    at += 8 + length + (length % 2);
  }
  if (!size || (canvas && (canvas.width !== size.width || canvas.height !== size.height))) return null;
  const head = Buffer.from("RIFF\0\0\0\0WEBP", "latin1");
  head.writeUInt32LE(parts.reduce((sum, part) => sum + part.length, 4), 4);
  return { type: "image/webp", ...size, parts: [head, ...parts] };
}
