/**
 * Runs the test suites on PostgreSQL instead of D1, unchanged:
 *
 *   PGHOST=... PG_TEMPLATE=registry_template node --import ./tests/on-postgres.mjs --test tests/accounts.test.mjs
 *
 * PG_TEMPLATE is a database with ../neon/registry/schema.sql and the rows that
 * the migrations add. Each D1 database of a suite becomes a copy of it, which
 * is dropped at the end. The Workers reach it through a service in this process.
 */
import { createRequire, registerHooks } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const SELF = import.meta.url;
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "miniflare" && context.parentURL?.endsWith(".test.mjs") ? { url: `${SELF}?miniflare`, shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    if (url !== `${SELF}?miniflare`) return next(url, context);
    return { format: "module", shortCircuit: true, source: `export * from "miniflare-real"; export { PostgresMiniflare as Miniflare, convert as convertV4MiniflareOptions } from ${JSON.stringify(SELF)};`
      .replace("miniflare-real", pathToFileURL(createRequire(SELF).resolve("miniflare")).href) };
  },
});

const require = createRequire(SELF);
const { Miniflare, convertV4MiniflareOptions } = require("miniflare");
const pg = createRequire(process.env.PG_MODULES ?? SELF)("pg");
const { postgresDatabase } = await import("../shared/postgres.js");

const migrations = new URL("../registry-db/migrations/", SELF);
/** The suites apply the migrations. Here the template has them already. */
const applied = new Set(readdirSync(migrations).flatMap((file) =>
  readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "").split(";").map((sql) => sql.trim()).filter(Boolean)));
const DONE = { success: true, results: [], meta: { changes: 0 } };

const admin = () => new pg.Client({ database: "postgres" });
async function as(work) {
  const client = admin();
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
}

const ENTRY = "__on_postgres.js";
const wrapper = (entry, source) => {
  const objects = [...source.matchAll(/^export (?:const (\w+) = \{|\{ (site) \})/gm)].map((match) => match[1] ?? match[2]);
  const classes = [...source.matchAll(/^export (?:class (\w+)|\{ (OrgLock) \})/gm)].map((match) => match[1] ?? match[2]);
  return `import * as all from ${JSON.stringify(`./${entry}`)};
    const ask = async (service, batch, statements) => {
      const answer = await (await service.fetch("http://postgres/", { method: "POST", body: JSON.stringify({ batch, statements }) })).json();
      if (answer.error) throw new Error(answer.error);
      return answer.results;
    };
    const database = (service) => {
      const statement = (sql, values = []) => ({
        sql, values,
        bind: (...given) => { if (given.includes(undefined)) throw new TypeError("undefined in bind"); return statement(sql, given); },
        all: async () => (await ask(service, false, [{ sql, values }]))[0],
        run: async () => (await ask(service, false, [{ sql, values }]))[0],
        first: async (column) => { const row = (await ask(service, false, [{ sql, values }]))[0].results[0]; return row === undefined ? null : column === undefined ? row : row[column]; },
      });
      return { prepare: (sql) => statement(sql), batch: (list) => ask(service, true, list.map(({ sql, values }) => ({ sql, values }))) };
    };
    const wrap = (worker) => Object.fromEntries(Object.entries(worker).map(([name, handler]) =>
      [name, typeof handler === "function" ? (first, env, context) => handler.call(worker, first, { ...env, DB: database(env.POSTGRES) }, context) : handler]));
    export default wrap(all.default);
    ${objects.map((name) => `export const ${name} = wrap(all.${name});`).join("\n")}
    ${classes.map((name) => `export const ${name} = all.${name};`).join("\n")}`;
};

const databases = new WeakMap();
/** Takes D1 out of the options before they are converted. */
export function convert(options) {
  const state = { names: new Map(), open: null };
  for (const worker of options.workers ?? [options]) {
    if (!worker.d1Databases) continue;
    const ids = Object.entries(worker.d1Databases);
    for (const [binding, id] of ids) state.names.set(binding, id);
    delete worker.d1Databases;
    // A Worker that only holds the database for the suite.
    if (!Array.isArray(worker.modules)) continue;
    const entry = relative(worker.modulesRoot, worker.modules[0].path);
    worker.modules = [{ type: "ESModule", path: join(worker.modulesRoot, ENTRY), contents: wrapper(entry, readFileSync(worker.modules[0].path, "utf8")) }, ...worker.modules];
    worker.serviceBindings = { ...worker.serviceBindings, POSTGRES: async (request) => {
      const { batch, statements } = await request.json();
      const db = await state.open(ids[0][1]);
      try {
        const list = statements.map(({ sql, values }) => db.prepare(sql).bind(...values));
        return Response.json({ results: batch ? await db.batch(list) : [await list[0].all()] });
      } catch (error) {
        console.error("PG", error.code ?? "", error.message, "|", statements.map(({ sql }) => sql.replace(/\s+/g, " ")).join(" ;; ").slice(0, 700));
        return Response.json({ error: error.message });
      }
    } };
  }
  const converted = convertV4MiniflareOptions(options);
  databases.set(converted, state);
  return converted;
}

export class PostgresMiniflare {
  #pools = new Map();
  #names;
  #made = [];
  #mf;
  constructor(options) {
    const state = databases.get(options);
    this.#names = state.names;
    state.open = (id) => this.#database(id);
    this.#mf = new Miniflare(options);
  }
  #database(id) {
    if (!this.#pools.has(id)) {
      this.#pools.set(id, (async () => {
        const name = `test_${process.pid}_${this.#pools.size}_${id.replace(/\W/g, "_")}`;
        await as((client) => client.query(`CREATE DATABASE ${name} TEMPLATE ${process.env.PG_TEMPLATE}`));
        const pool = new pg.Pool({ database: name, max: 8 });
        pool.on("error", () => {});
        this.#made.push([name, pool]);
        const real = postgresDatabase(pool);
        return { ...real, prepare: (sql) => (applied.has(sql.trim()) ? { run: async () => DONE, all: async () => DONE } : real.prepare(sql)) };
      })());
    }
    return this.#pools.get(id);
  }
  getD1Database(binding) { return this.#database(this.#names.get(binding)); }
  async dispose() {
    await this.#mf.dispose();
    for (const [name, pool] of this.#made) {
      await pool.end();
      await as((client) => client.query(`DROP DATABASE ${name}`));
    }
  }
  getDurableObjectNamespace(...args) { return this.#mf.getDurableObjectNamespace(...args); }
  getWorker(...args) { return this.#mf.getWorker(...args); }
  getR2Bucket(...args) { return this.#mf.getR2Bucket(...args); }
  getBindings(...args) { return this.#mf.getBindings(...args); }
  dispatchFetch(...args) { return this.#mf.dispatchFetch(...args); }
  get ready() { return this.#mf.ready; }
}
