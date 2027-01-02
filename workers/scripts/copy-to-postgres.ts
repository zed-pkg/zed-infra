/**
 * Copies an export of the registry's D1 database into an empty PostgreSQL
 * database that has ../../neon/registry/schema.sql, and compares every row:
 *
 *   node scripts/copy-to-postgres.ts registry.sql "$DIRECT_URL"
 *   node scripts/copy-to-postgres.ts registry.sql "$DIRECT_URL" --compare
 *
 * All of it is one transaction, which is kept only if nothing differs. The
 * output has names of tables and numbers, and never a value. An export holds
 * personal data and hashes of secrets, so delete it afterwards.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

type Row = Record<string, string | number | null>;
/** What we use of a client of node-postgres. */
type Client = { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> };
type Table = { name: string; columns: string[]; rows: Row[] };
export type Difference = { table: string; d1: number; postgres: number; onlyInD1: number; onlyInPostgres: number };

const BATCH = 500;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The tables of the registry, with the number of each row where PostgreSQL keeps it. */
async function tablesOf(d1: DatabaseSync, client: Client): Promise<Table[]> {
  const { rows } = await client.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'");
  const there = new Map<string, Set<string>>();
  for (const { table_name, column_name } of rows) there.set(table_name, (there.get(table_name) ?? new Set()).add(column_name));
  const names = d1.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'd1_migrations' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").all().map(({ name }) => String(name));
  const parents = new Map(names.map((name) => [name, d1.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all().map((key) => String(key.table)).filter((other) => other !== name)]));
  const sorted: string[] = [];
  while (sorted.length < names.length) {
    const next = names.filter((name) => !sorted.includes(name) && parents.get(name)!.every((parent) => sorted.includes(parent)));
    if (!next.length) throw new Error("tables refer to each other in a circle");
    sorted.push(...next);
  }
  return sorted.map((name) => {
    const columns = d1.prepare(`PRAGMA table_info(${quote(name)})`).all().map((column) => String(column.name));
    const missing = columns.filter((column) => !there.get(name)?.has(column));
    if (missing.length) throw new Error(`PostgreSQL has no ${name}.${missing.join(", ")}`);
    const numbered = there.get(name)!.has("rowid") && !columns.includes("rowid");
    // A row can refer to an earlier one of its own table, so the order counts.
    const order = d1.prepare("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(name)!.wr ? "" : " ORDER BY rowid";
    const list = [...(numbered ? ["rowid"] : []), ...columns];
    const all = d1.prepare(`SELECT ${list.map((column) => (column === "rowid" ? "rowid AS rowid" : quote(column))).join(", ")} FROM ${quote(name)}${order}`).all();
    return { name, columns: list, rows: all as Row[] };
  });
}

async function compareTables(tables: Table[], client: Client): Promise<Difference[]> {
  const differences: Difference[] = [];
  for (const { name, columns, rows } of tables) {
    // Numbers as text, so that nothing is rounded on the way.
    const { rows: found } = await client.query(`SELECT json_build_array(${columns.map((column) => `${quote(column)}::text`).join(", ")})::text AS line FROM ${quote(name)}`);
    const hash = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("base64");
    const left = new Map<string, number>();
    for (const row of rows) {
      const key = hash(columns.map((column) => (row[column] === null ? null : String(row[column]))));
      left.set(key, (left.get(key) ?? 0) + 1);
    }
    let onlyInPostgres = 0;
    for (const { line } of found) {
      const key = hash(JSON.parse(line));
      const n = left.get(key) ?? 0;
      if (n) left.set(key, n - 1);
      else onlyInPostgres += 1;
    }
    const onlyInD1 = [...left.values()].reduce((sum, n) => sum + n, 0);
    if (onlyInD1 || onlyInPostgres) differences.push({ table: name, d1: rows.length, postgres: found.length, onlyInD1, onlyInPostgres });
  }
  return differences;
}

export async function compare(d1: DatabaseSync, client: Client): Promise<Difference[]> {
  return compareTables(await tablesOf(d1, client), client);
}

/** The number of rows per table. Throws, and leaves nothing, if a table is not empty or a row differs. */
export async function copy(d1: DatabaseSync, client: Client): Promise<Record<string, number>> {
  await client.query("BEGIN");
  try {
    const tables = await tablesOf(d1, client);
    for (const { name } of tables) {
      await client.query(`LOCK TABLE ${quote(name)} IN EXCLUSIVE MODE`);
      if ((await client.query(`SELECT 1 FROM ${quote(name)} LIMIT 1`)).rows.length) throw new Error(`${name} is not empty`);
    }
    for (const { name, columns, rows } of tables) {
      const list = columns.map(quote).join(", ");
      for (let start = 0; start < rows.length; start += BATCH) {
        await client.query(`INSERT INTO ${quote(name)} (${list}) SELECT ${list} FROM json_populate_recordset(NULL::${quote(name)}, $1::json) WITH ORDINALITY ORDER BY ordinality`,
          [JSON.stringify(rows.slice(start, start + BATCH))]);
      }
    }
    // The next row gets a number after the copied ones.
    const { rows: counters } = await client.query(
      `SELECT table_name, column_name, pg_get_serial_sequence(quote_ident(table_name), column_name) AS sequence
       FROM information_schema.columns WHERE table_schema = 'public' AND is_identity = 'YES' AND table_name = ANY($1)`, [tables.map(({ name }) => name)]);
    counters.push({ table_name: "versions", column_name: "rowid", sequence: "public.versions_rowid" });
    for (const { table_name, column_name, sequence } of counters) {
      await client.query(`SELECT setval($1::regclass, greatest(max(${quote(column_name)}), 1), max(${quote(column_name)}) IS NOT NULL) FROM ${quote(table_name)}`, [sequence]);
    }
    const differences = await compareTables(tables, client);
    if (differences.length) throw new Error(`not the same: ${JSON.stringify(differences)}`);
    await client.query("COMMIT");
    return Object.fromEntries(tables.map(({ name, rows }) => [name, rows.length]));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, url, mode] = process.argv.slice(2);
  if (!file || !url || (mode && mode !== "--compare")) throw new Error("usage: copy-to-postgres.ts <export.sql> <address> [--compare]");
  if (new URL(url).hostname.includes("-pooler")) throw new Error("use the direct address, without -pooler");
  const d1 = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  d1.exec(readFileSync(file, "utf8"));
  const pg = createRequire(process.env.PG_MODULES ?? import.meta.url)("pg");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (mode) {
      const differences = await compare(d1, client);
      console.log(differences.length ? differences : "every table is the same");
      process.exitCode = differences.length ? 1 : 0;
    } else {
      console.log(await copy(d1, client));
    }
    console.log("versions in the export:", { ...d1.prepare("SELECT count(*) AS rows, max(rowid) AS last FROM versions").get() });
  } finally {
    await client.end();
  }
}
