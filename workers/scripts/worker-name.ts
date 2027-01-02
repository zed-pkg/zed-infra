/** Print the name of the Worker that a wrangler.toml describes. */
import { readFileSync } from "node:fs";

import { parse } from "smol-toml";

const [path] = process.argv.slice(2);
if (!path) throw new Error("usage: node worker-name.ts path/to/wrangler.toml");
const { name } = parse(readFileSync(path, "utf8"));
if (typeof name !== "string" || name === "") throw new Error(`${path} has no name`);
console.log(name);
