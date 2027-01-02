/**
 * Makes the database that the tests on PostgreSQL copy, as on-postgres.ts
 * describes it:
 *
 *   PGHOST=... PG_TEMPLATE=registry_template node tests/postgres-template.ts
 *
 * The rows come from the D1 migrations, and every table is compared.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";

import { copy } from "../scripts/copy-to-postgres.ts";

const pg = createRequire(import.meta.url)("pg");
const name = process.env.PG_TEMPLATE ?? "";
if (!/^[a-z_]+_template$/.test(name)) throw new Error("PG_TEMPLATE must end in _template");

const d1 = new DatabaseSync(":memory:");
const migrations = new URL("../registry-db/migrations/", import.meta.url);
for (const file of readdirSync(migrations).sort()) d1.exec(readFileSync(new URL(file, migrations), "utf8"));

const admin = new pg.Client({ database: "postgres" });
await admin.connect();
await admin.query(`DROP DATABASE IF EXISTS ${name}`);
await admin.query(`CREATE DATABASE ${name}`);
await admin.end();
const client = new pg.Client({ database: name });
await client.connect();
await client.query(readFileSync(new URL("../../neon/registry/schema.sql", import.meta.url), "utf8"));
const counts = await copy(d1, client);
await client.end();
console.log(`${name}: ${Object.keys(counts).length} tables, ${counts.reserved_orgs} reserved names`);
