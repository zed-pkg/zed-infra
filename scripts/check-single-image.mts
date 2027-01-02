/**
 * Reads an image manifest from stdin, and refuses a list of several
 * architectures, because Lambda takes only a single image.
 */

import { text } from "node:stream/consumers";

const manifest: unknown = JSON.parse(await text(process.stdin));
if (typeof manifest !== "object" || manifest === null) throw new Error("that is not an image manifest");
if ("manifests" in manifest) {
  console.error("error: Lambda destination is still a multi-architecture index");
  process.exitCode = 1;
}
