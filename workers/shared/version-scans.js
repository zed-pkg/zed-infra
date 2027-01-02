/** Keeping what the scan of each version found, in D1. */

import { publicFindings, RULES, SCAN_RULES } from "./package-scan.js";
import { unixNow } from "./registry-db.js";

export async function saveScan(db, { org, name, version }, { level, findings, complete }, now = unixNow()) {
  await db
    .prepare(
      `INSERT INTO version_scans (org, name, version, rules, level, findings, complete, scanned_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT (org, name, version) DO UPDATE SET rules = ?4, level = ?5, findings = ?6, complete = ?7, scanned_at = ?8, tries = 0, retry_at = NULL`,
    )
    .bind(org, name, version, SCAN_RULES, level, JSON.stringify(findings), complete ? 1 : 0, now)
    .run();
}

/**
 * The scan of one version as `{ level, complete, scannedAt, findings }`, or null
 * while there is none. Findings are `{ rule, level, text, path?, line? }`. Only
 * members may have `all` of it, because it says where secrets are.
 */
export async function scanOf(db, { org, name, version }, { all = false } = {}) {
  const row = await db
    .prepare("SELECT level, findings, complete, scanned_at FROM version_scans WHERE org = ? AND name = ? AND version = ? AND rules IS NOT NULL")
    .bind(org, name, version)
    .first();
  if (!row) return null;
  // A rule that has gone since has no text any more.
  const found = JSON.parse(row.findings).filter(({ rule }) => Object.hasOwn(RULES, rule));
  return {
    level: row.level,
    complete: row.complete === 1,
    scannedAt: row.scanned_at,
    findings: (all ? found : publicFindings(found)).map((finding) => ({ ...finding, level: RULES[finding.rule].level, text: RULES[finding.rule].text })),
  };
}
