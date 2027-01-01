/** What the security scan found in a version, as a part of a package's page. */

import { day, escape, table } from "./pages.js";

const HEADLINE = {
  none: "Nothing was found.",
  low: "Worth knowing:",
  medium: "Look at this before you use it:",
  high: "Be careful. This is often a sign of a harmful package, or of a leaked secret:",
};

/** `scan` is the answer of `scanOf`. */
export function scanSection(version, scan) {
  const title = "<h2>Security scan</h2>";
  if (!scan) return `${title}<p>Version <code>${escape(version)}</code> has not been scanned yet.</p>`;
  const rows = scan.findings.map(
    ({ level, text, path, line }) =>
      `<tr><td>${escape(level)}</td><td>${escape(text)}</td><td>${path ? `<code>${visible(path)}</code>${line ? `, line ${line}` : ""}` : ""}</td></tr>`,
  );
  return `${title}<p>Version <code>${escape(version)}</code>, ${day(scan.scannedAt)}. ${HEADLINE[scan.level]}</p>
    ${rows.length ? table(["Level", "What", "Where"], rows) : ""}
    ${scan.complete ? "" : "<p>A part of this version was too large to scan, or could not be read.</p>"}
    <p class="note">The scan looks for leaked secrets, hidden code and scripts that download programs. It cannot prove that a package is safe.</p>`;
}

/** Without letters that are invisible or turn a name around. */
const visible = (path) => escape(path.replace(/[\p{Cf}\p{Co}\p{Cn}\p{Cc}]/gu, "\ufffd"));
