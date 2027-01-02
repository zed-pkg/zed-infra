/**
 * The part of D1's interface that our code uses, on PostgreSQL. So the same
 * statements run on both until the registry has moved (../../neon/registry/README.md).
 *
 * D1 runs one write at a time, and the code relies on it: many statements look
 * at other rows before they write. Here a write, and a batch, is a SERIALIZABLE
 * transaction instead. If two do not fit one after the other, PostgreSQL stops
 * one of them and it runs again.
 */

const TRIES = 8;
/** serialization_failure and deadlock_detected. Nothing was stored. */
const AGAIN = new Set(["40001", "40P01"]);
/**
 * unique_violation. Two writes at once can end in this instead, and then the
 * statement finds the other row the next time. A real duplicate fails again.
 */
const TAKEN = "23505";
const BIGINT = 20;
const BOOLEAN = 16;
const NUMERIC = 1700;
const JSON_TYPE = 114;

function number(text) {
  const value = Number(text);
  if (Math.abs(value) > Number.MAX_SAFE_INTEGER) throw new RangeError("a number in the database is too large for JavaScript");
  return value;
}
/** SQLite has no booleans, and D1 gives JSON as text. */
const PARSERS = new Map([[BIGINT, number], [NUMERIC, number], [BOOLEAN, (text) => (text === "t" ? 1 : 0)], [JSON_TYPE, (text) => text]]);
const types = { getTypeParser: (type) => PARSERS.get(type) ?? ((text) => text) };

/** What SQLite writes differently. Text in quotes is taken out before. */
const DIALECT = [
  [/\bIS NOT (?!NULL\b|DISTINCT\b)/g, "IS DISTINCT FROM "],
  [/\bIS (?!NULL\b|NOT\b|DISTINCT\b)/g, "IS NOT DISTINCT FROM "],
  [/\b([\w.]+) ->> /g, "($1::json) ->> "],
  [/\bjson_each\(/g, "sqlite_json_each("],
  [/\bjson_group_array\(/g, "json_agg("],
  [/\bjson_object\(/g, "json_build_object("],
  [/\bjson_array\(/g, "json_build_array("],
  [/\bchanges\(\)/g, "current_setting('zpkg.changes')::bigint"],
  [/\bAS INTEGER\)/g, "AS bigint)"],
  // Without quotes the name would come back in small letters.
  [/\bAS ([a-z]+[A-Z]\w*)/g, 'AS "$1"'],
];

/**
 * `sql` and these values as `{ text, values }`. Types are written down, because
 * PostgreSQL cannot always tell. A null becomes part of the text: as a value it
 * would need the type of whatever it is compared with.
 */
export function translate(sql, values) {
  const quoted = [];
  let text = sql.replace(/'(?:[^']|'')*'/g, (one) => `\u0001${quoted.push(one) - 1}\u0001`);
  for (const [from, to] of DIALECT) text = text.replace(from, to);
  let next = 0;
  const used = [];
  const places = new Map();
  text = text.replace(/\?(\d*)/g, (_, given) => {
    next = given ? Number(given) : next + 1;
    const value = values[next - 1];
    if (value === undefined) throw new TypeError(`no value for ?${next}`);
    if (value === null) return "NULL";
    if (!places.has(next)) places.set(next, used.push(value));
    return `$${places.get(next)}::${typeof value === "string" ? "text" : "bigint"}`;
  });
  return { text: text.replace(/\u0001(\d+)\u0001/g, (_, at) => quoted[at]), values: used };
}

function plain(value) {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === null || typeof value === "string" || Number.isSafeInteger(value)) return value;
  throw new TypeError(`cannot store a value of type ${typeof value}`);
}

const isRead = (sql) => /^\s*SELECT\b/i.test(sql);
const usesChanges = ({ sql }) => /\bchanges\(\)/.test(sql);

async function execute(client, { sql, values }) {
  const { rows, rowCount, command } = await client.query({ ...translate(sql, values), types });
  return { success: true, results: rows, meta: { changes: command === "SELECT" ? 0 : rowCount } };
}

async function transaction(client, statements) {
  await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  try {
    const results = [];
    for (const [n, statement] of statements.entries()) {
      if (usesChanges(statement)) {
        await client.query({ text: "SELECT set_config('zpkg.changes', $1, true)", values: [String(results[n - 1]?.meta.changes ?? 0)] });
      }
      results.push(await execute(client, statement));
    }
    await client.query("COMMIT");
    return results;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** `pool` is one of node-postgres. */
export function postgresDatabase(pool) {
  async function write(statements) {
    for (let n = 1; ; n += 1) {
      const client = await pool.connect();
      let broken;
      try {
        return await transaction(client, statements);
      } catch (error) {
        // Without a code the connection failed, and it is not used again.
        if (error.code === undefined) broken = error;
        if (!(AGAIN.has(error.code) && n < TRIES) && !(error.code === TAKEN && n < 3)) throw error;
      } finally {
        client.release(broken);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * 2 ** n));
    }
  }

  class Statement {
    constructor(sql, values = []) {
      this.sql = sql;
      this.values = values;
    }
    bind(...values) {
      return new Statement(this.sql, values.map(plain));
    }
    async all() {
      return isRead(this.sql) ? execute(pool, this) : (await write([this]))[0];
    }
    run() {
      return this.all();
    }
    async first(column) {
      const [row] = (await this.all()).results;
      if (row === undefined) return null;
      return column === undefined ? row : row[column];
    }
  }

  return { prepare: (sql) => new Statement(sql), batch: (statements) => write(statements) };
}
