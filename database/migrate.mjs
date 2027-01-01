import pg from "pg";
import assert from "node:assert/strict";
import { load } from "./history.mjs";

// Use the direct endpoint of a dedicated test branch. No customer/admin fallback, no URL on argv.
export function connection(env) {
  const { SHADOW_HOST: host, SHADOW_USER: user, SHADOW_PASSWORD: password, SHADOW_DATABASE: database } = env;
  assert.ok(host && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/.test(host) && !host.includes("-pooler."), "direct Neon host required");
  assert.ok(user && database && password && env.CONFIRM_SHADOW_TARGET === host + "/" + database, "confirm the shadow endpoint and database");
  return { host, user, database, password, port: 5432, ssl: { rejectUnauthorized: true },
    connectionTimeoutMillis: 10000, application_name: "zpkg-shadow-migration" };
}

export async function migrate(client, apply, files = load().shadow) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'; SET LOCAL search_path = pg_catalog");
    await client.query("SELECT pg_advisory_xact_lock(864922117, 1)");
    const { rows: [state] } = await client.query("SELECT to_regclass('zpkg_shadow.migrations') IS NOT NULL AS present");
    if (!state.present) {
      // An existing unmanaged schema must never be adopted silently.
      await client.query("CREATE SCHEMA zpkg_shadow; REVOKE ALL ON SCHEMA zpkg_shadow FROM PUBLIC");
      await client.query(`CREATE TABLE zpkg_shadow.migrations (
        name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`);
    }
    const { rows } = await client.query('SELECT name, sha256 FROM zpkg_shadow.migrations ORDER BY name COLLATE "C"');
    assert.deepEqual(rows, files.slice(0, rows.length).map(({ name, sha256 }) => ({ name, sha256 })),
      "database has unknown, missing or changed migrations");
    const pending = files.slice(rows.length);
    for (const { name, sha256, sql } of pending) {
      // Trusted, reviewed transactional DDL only. Do not put transaction control in migration files.
      await client.query(sql);
      await client.query("INSERT INTO zpkg_shadow.migrations(name, sha256) VALUES ($1, $2)", [name, sha256]);
    }
    await client.query(apply === true ? "COMMIT" : "ROLLBACK");
    return pending.map(file => file.name);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  assert.ok(["rehearse", "apply-shadow"].includes(mode), "choose rehearse or apply-shadow");
  const client = new pg.Client(connection(process.env));
  try {
    await client.connect();
    console.log(mode, await migrate(client, mode === "apply-shadow"));
  } catch (error) {
    console.error("Shadow migration failed", error.code ?? "check configuration and connectivity");
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
