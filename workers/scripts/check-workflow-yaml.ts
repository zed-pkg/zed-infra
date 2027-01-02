/** Refuse GitHub workflows that are not valid YAML. Another folder can be given to check that one. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseAllDocuments } from "yaml";

const folder = process.argv[2] ?? fileURLToPath(new URL("../../.github/workflows", import.meta.url));
const files = readdirSync(folder).filter((file) => /\.ya?ml$/.test(file)).sort();
if (files.length === 0) throw new Error(`no workflows in ${folder}`);

for (const file of files) {
  try {
    for (const document of parseAllDocuments(readFileSync(join(folder, file), "utf8"))) {
      // An unknown tag is only a warning, and an unknown alias fails only when the values are read.
      const [problem] = [...document.errors, ...document.warnings];
      if (problem) throw problem;
      document.toJS();
    }
  } catch (error) {
    console.error(`${file}: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
console.log(`checked ${files.length} YAML files`);
