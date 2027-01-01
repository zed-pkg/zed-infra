#!/usr/bin/env node
/**
 * Turn a registry backup into SQL for an empty database that has the schema.
 *
 *   node scripts/restore-registry-backup.mjs backup.jsonl.gz > restore.sql
 *
 * Every token comes back revoked. A token revoked after the backup was taken
 * looks valid in it, and that is often a token somebody stole.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

import { TABLES } from "../registry-backup/src/index.js";

function literal(value) {
  if (value === null) return "NULL";
  if (Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string" && !value.includes("\0")) return `'${value.replaceAll("'", "''")}'`;
  throw new Error(`cannot restore a value of type ${typeof value}`);
}

export function restoreStatements(gzipped) {
  const [header, ...rest] = gunzipSync(gzipped).toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  if (header?.format !== 1) throw new Error("not a registry backup this script understands");
  const { counts } = rest.pop() ?? {};
  if (!counts) throw new Error("the backup is incomplete: its last line is missing");

  const revokedAt = Math.floor(Date.parse(header.at) / 1000);
  if (!Number.isSafeInteger(revokedAt)) throw new Error("the backup does not say when it was taken");
  if (Object.keys(counts).length !== TABLES.length || TABLES.some((table) => !Number.isSafeInteger(counts[table]) || counts[table] < 0)) {
    throw new Error("incomplete or unexpected table manifest");
  }
  const byTable = new Map(TABLES.map((table) => [table, []]));
  for (const { table, row: copied } of rest) {
    if (!byTable.has(table)) throw new Error(`unknown table ${table}`);
    if (!copied || typeof copied !== "object" || Array.isArray(copied) || !Object.keys(copied).length) {
      throw new Error(`bad row in ${table}`);
    }
    // A restore cannot establish whether a grant is still valid. Never replay a pending handoff.
    const row = { ...copied };
    if (table === "tokens") row.revoked_at ??= revokedAt;
    if (table === "org_codes") row.ended_at ??= revokedAt;
    if ((table === "org_transfers" || table === "package_moves") && row.ended_at == null) {
      row.ended_at = revokedAt;
      row.outcome = "void";
    }
    if (table === "authenticators") row.new_secret = null;
    const columns = Object.keys(row);
    if (!columns.every((column) => /^[a-z_0-9]+$/.test(column))) throw new Error(`bad column name in ${table}`);
    byTable.get(table).push(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${Object.values(row).map(literal).join(", ")});`);
  }
  for (const table of TABLES) {
    if (byTable.get(table).length !== counts[table]) throw new Error(`the backup is incomplete: ${table}`);
  }
  // Parents first, the reverse of the order they were read in.
  // Count recovery rows for completeness but never resurrect a consumed code.
  return TABLES.toReversed().filter((table) => table !== "recovery_codes").flatMap((table) => byTable.get(table));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("usage: restore-registry-backup.mjs <backup.jsonl.gz>");
  process.stdout.write(`${restoreStatements(readFileSync(process.argv[2])).join("\n")}\n`);
}
