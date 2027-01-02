/**
 * Whether the workflows are valid YAML. Run it from the root of the repository:
 *
 *   node workers/scripts/check-yaml.ts
 */

import { realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { parseAllDocuments } from "yaml";

const FOLDER = ".github/workflows";

/** What is wrong with this text, one line for each problem. */
export const problemsIn = (text: string): string[] => {
  return [...parseAllDocuments(text)].flatMap((document) => {
    // An unknown tag is only a warning.
    const found = [...document.errors, ...document.warnings].map(({ message }) => message);
    if (found.length > 0) return found;
    try {
      // An alias of nothing is found only when the values are read.
      document.toJS();
      return [];
    } catch (error) {
      return [error instanceof Error ? error.message : String(error)];
    }
  });
};

if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = (await readdir(FOLDER)).filter((name) => /\.ya?ml$/.test(name)).sort();
  // An empty folder would otherwise pass without a check.
  if (files.length === 0) throw new Error(`no workflows in ${FOLDER}`);
  for (const name of files) {
    for (const problem of problemsIn(await readFile(`${FOLDER}/${name}`, "utf8"))) {
      console.error(`${FOLDER}/${name}: ${problem}`);
      process.exitCode = 1;
    }
  }
  console.log(`validated ${files.length} YAML files`);
}
