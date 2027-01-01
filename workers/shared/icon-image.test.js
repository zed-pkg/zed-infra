import assert from "node:assert/strict";
import test from "node:test";
import { crc32, deflateSync } from "node:zlib";

import { cleanIcon } from "./icon-image.js";

const SECRET = "secret-place";
/** Made by libvips, each with "secret-place" in its EXIF data, except for `wide`. */
const FILES = {
  jpeg: "/9j/4QDWRXhpZgAASUkqAAgAAAAHABIBAwABAAAAAQAAABoBBQABAAAAYgAAABsBBQABAAAAagAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAJiCAgANAAAAcgAAAGmHBAABAAAAgAAAAAAAAAA4YwAA6AMAADhjAADoAwAAc2VjcmV0LXBsYWNlAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAAIAAAAAOgBAABAAAAIAAAAAAAAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAgACADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAYH/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AjgEK10AAAAAB/9k=",
  progressive: "/9j/4QDWRXhpZgAASUkqAAgAAAAHABIBAwABAAAAAQAAABoBBQABAAAAYgAAABsBBQABAAAAagAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAJiCAgANAAAAcgAAAGmHBAABAAAAgAAAAAAAAAA4YwAA6AMAADhjAADoAwAAc2VjcmV0LXBsYWNlAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAAIAAAAAOgBAABAAAAIAAAAAAAAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wgARCAAgACADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAWAQEBAQAAAAAAAAAAAAAAAAAABQb/2gAMAwEAAhADEAAAAYwha4AAD//EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEAAQUCB//EABQRAQAAAAAAAAAAAAAAAAAAACD/2gAIAQMBAT8BH//EABQRAQAAAAAAAAAAAAAAAAAAACD/2gAIAQIBAT8BH//EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEABj8CB//EABQQAQAAAAAAAAAAAAAAAAAAAED/2gAIAQEAAT8hB//aAAwDAQACAAMAAAAQ9999/8QAFBEBAAAAAAAAAAAAAAAAAAAAIP/aAAgBAwEBPxAf/8QAFBEBAAAAAAAAAAAAAAAAAAAAIP/aAAgBAgEBPxAf/8QAFBABAAAAAAAAAAAAAAAAAAAAQP/aAAgBAQABPxAH/9k=",
  lossy: "UklGRjgBAABXRUJQVlA4WAoAAAAIAAAAHwAAHwAAVlA4ID4AAABQAwCdASogACAAPm00lkekIyIhKAgAgA2JZQB2APwAAI1/sAD+7nZ///mCV+QbyF//+ysfSsfSsfuUAAAAAEVYSUbUAAAARXhpZgAASUkqAAgAAAAHABIBAwABAAAAAQAAABoBBQABAAAAYgAAABsBBQABAAAAagAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAJiCAgANAAAAcgAAAGmHBAABAAAAgAAAAAAAAAA4YwAA6AMAADhjAADoAwAAc2VjcmV0LXBsYWNlAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAAIAAAAAOgBAABAAAAIAAAAAAAAAA=",
  lossless: "UklGRgoBAABXRUJQVlA4WAoAAAAIAAAAHwAAHwAAVlA4TBAAAAAvH8AHAAfQmTJH/wMR0f8ARVhJRtQAAABFeGlmAABJSSoACAAAAAcAEgEDAAEAAAABAAAAGgEFAAEAAABiAAAAGwEFAAEAAABqAAAAKAEDAAEAAAACAAAAEwIDAAEAAAABAAAAmIICAA0AAAByAAAAaYcEAAEAAACAAAAAAAAAADhjAADoAwAAOGMAAOgDAABzZWNyZXQtcGxhY2UAAAYAAJAHAAQAAAAwMjEwAZEHAAQAAAABAgMAAKAHAAQAAAAwMTAwAaADAAEAAAD//wAAAqAEAAEAAAAgAAAAA6AEAAEAAAAgAAAAAAAAAA==",
  alpha: "UklGRkoBAABXRUJQVlA4WAoAAAAYAAAAHwAAHwAAQUxQSAoAAAABB1DAiAhERP8DVlA4ID4AAACQAwCdASogACAAPm0ylUekIyIhKAgAgA2JZQB2APwA/AAAkyr4AP7Qyv//owXAcD30v//2Mx+0Z/jeAAAAAEVYSUbUAAAARXhpZgAASUkqAAgAAAAHABIBAwABAAAAAQAAABoBBQABAAAAYgAAABsBBQABAAAAagAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAJiCAgANAAAAcgAAAGmHBAABAAAAgAAAAAAAAAA4YwAA6AMAADhjAADoAwAAc2VjcmV0LXBsYWNlAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAAIAAAAAOgBAABAAAAIAAAAAAAAAA=",
  wide: "UklGRkwAAABXRUJQVlA4IEAAAACQAwCdASpAACAAPm02l0ikIyIhJAgAgA2JZwB2APwAAEaUKJlgAP7udn//+YJX5BvIX//7Kx9Kx9Kx+5QAAAAA",
};
const file = (name) => Buffer.from(FILES[name], "base64");

const chunk = (name, body) => {
  const data = Buffer.concat([Buffer.from(name), body]);
  const head = Buffer.alloc(4);
  const sum = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  sum.writeUInt32BE(crc32(data));
  return Buffer.concat([head, data, sum]);
};
function png(width, height = width, more = [], noise = 0) {
  const size = Buffer.alloc(13);
  size.writeUInt32BE(width);
  size.writeUInt32BE(height, 4);
  size.set([8, 0, 0, 0, 0], 8);
  const rows = Buffer.alloc((width + 1) * Math.min(height, 64));
  const pixels = noise ? Buffer.alloc(noise, 1) : deflateSync(rows);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", size), ...more, chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

test("a PNG keeps only what makes up the picture", () => {
  const plain = png(64);
  assert.deepEqual(cleanIcon(plain), { type: "image/png", bytes: plain });
  const more = ["tEXt", "eXIf", "iCCP", "acTL"].map((name) => chunk(name, Buffer.from(SECRET)));
  assert.deepEqual(cleanIcon(Buffer.concat([png(64, 64, more), Buffer.from("<script>")])).bytes, plain);
});

test("JPEG and WebP lose what programs and cameras add", () => {
  for (const [name, type] of [["jpeg", "image/jpeg"], ["progressive", "image/jpeg"], ["lossy", "image/webp"], ["lossless", "image/webp"], ["alpha", "image/webp"]]) {
    assert.ok(file(name).includes(SECRET), name);
    const cleaned = cleanIcon(Buffer.concat([file(name), Buffer.from("<script>")]));
    assert.equal(cleaned.type, type, name);
    assert.ok(!cleaned.bytes.includes(SECRET) && !cleaned.bytes.includes("<script>"), name);
    assert.deepEqual(cleanIcon(cleaned.bytes), cleaned, name);
  }
});

test("the size is checked", () => {
  assert.equal(cleanIcon(png(32)).error, undefined);
  assert.equal(cleanIcon(png(1024)).error, undefined);
  assert.equal(cleanIcon(png(31)).error, "bad_size");
  assert.equal(cleanIcon(png(1025)).error, "bad_size");
  assert.equal(cleanIcon(png(60000, 60000)).error, "bad_size");
  assert.equal(cleanIcon(png(64, 65)).error, "not_square");
  assert.equal(cleanIcon(file("wide")).error, "not_square");
  assert.equal(cleanIcon(png(64, 64, [], 100 * 1024)).error, "too_large");
});

test("whatever is cut off or something else is refused", () => {
  for (const text of ["", "x", "GIF89a", "<svg xmlns='http://www.w3.org/2000/svg'/>", "RIFF", "RIFF\x04\0\0\0WEBP"]) {
    assert.deepEqual(cleanIcon(Buffer.from(text, "latin1")), { error: "not_an_image" }, text);
  }
  for (const whole of [png(64), file("jpeg"), file("progressive"), file("lossy"), file("alpha")]) {
    for (let length = 0; length < whole.length; length += 7) {
      assert.equal(cleanIcon(whole.subarray(0, length)).error, "not_an_image", `${length} of ${whole.length}`);
    }
  }
});

test("a WebP that moves is refused", () => {
  const moving = file("alpha");
  moving.write("ANIM", moving.indexOf("ALPH"), "latin1");
  assert.deepEqual(cleanIcon(moving), { error: "animated" });
});
