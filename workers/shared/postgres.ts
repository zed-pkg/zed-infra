/**
 * The part of D1's interface that our code uses, on PostgreSQL. So the same
 * statements run on both until the registry has moved (../../neon/registry/README.md).
 *
 * D1 runs one write at a time, and the code relies on it: many statements look
 * at other rows before they write. Here a write, and a batch, is a SERIALIZABLE
 * transaction instead. If two do not fit one after the other, PostgreSQL stops
 * one of them and it runs again.
 */

type Value = string | number | null;
type Row = Record<string, unknown>;
type Bound = { sql: string; values: Value[] };
type Result = { success: true; results: Row[]; meta: { changes: number } };
type Query = { text: string; values?: Value[]; types?: typeof types };
/** What we use of node-postgres. */
type Client = { query(query: string | Query): Promise<{ rows: Row[]; rowCount: number | null; command: string }> };
type Pool = Client & { connect(): Promise<Client & { release(broken?: Error): void }> };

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

function number(text: string): number {
  const value = Number(text);
  if (Math.abs(value) > Number.MAX_SAFE_INTEGER) throw new RangeError("a number in the database is too large for JavaScript");
  return value;
}
/** SQLite has no booleans, and D1 gives JSON as text. */
const PARSERS = new Map<number, (text: string) => Value>([[BIGINT, number], [NUMERIC, number], [BOOLEAN, (text) => (text === "t" ? 1 : 0)], [JSON_TYPE, (text) => text]]);
const types = { getTypeParser: (type: number) => PARSERS.get(type) ?? ((text: string) => text) };

/** What SQLite writes differently. Text in quotes is taken out before. */
const DIALECT: [RegExp, string][] = [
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
export function translate(sql: string, values: Value[]): { text: string; values: Value[] } {
  const quoted: string[] = [];
  let text = sql.replace(/'(?:[^']|'')*'/g, (one) => `\u0001${quoted.push(one) - 1}\u0001`);
  for (const [from, to] of DIALECT) text = text.replace(from, to);
  let next = 0;
  const used: Value[] = [];
  const places = new Map<number, number>();
  text = text.replace(/\?(\d*)/g, (_, given: string) => {
    next = given ? Number(given) : next + 1;
    const value = values[next - 1];
    if (value === undefined) throw new TypeError(`no value for ?${next}`);
    if (value === null) return "NULL";
    if (!places.has(next)) places.set(next, used.push(value));
    return `$${places.get(next)}::${typeof value === "string" ? "text" : "bigint"}`;
  });
  return { text: text.replace(/\u0001(\d+)\u0001/g, (_, at: string) => quoted[Number(at)]), values: used };
}

function plain(value: unknown): Value {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === null || typeof value === "string" ) return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new TypeError(`cannot store a value of type ${typeof value}`);
}

const isRead = (sql: string) => /^\s*SELECT\b/i.test(sql);
const usesChanges = ({ sql }: Bound) => /\bchanges\(\)/.test(sql);

async function execute(client: Client, { sql, values }: Bound): Promise<Result> {
  const { rows, rowCount, command } = await client.query({ ...translate(sql, values), types });
  return { success: true, results: rows, meta: { changes: command === "SELECT" ? 0 : (rowCount ?? 0) } };
}

async function transaction(client: Client, statements: Bound[]): Promise<Result[]> {
  await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  try {
    const results: Result[] = [];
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
export function postgresDatabase(pool: Pool) {
  async function write(statements: Bound[]): Promise<Result[]> {
    for (let n = 1; ; n += 1) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        return await transaction(client, statements);
      } catch (caught) {
        const error = caught as Error & { code?: string };
        // Without a code the connection failed, and it is not used again.
        if (error.code === undefined) broken = error;
        if (!(AGAIN.has(error.code ?? "") && n < TRIES) && !(error.code === TAKEN && n < 3)) throw error;
      } finally {
        client.release(broken);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * 2 ** n));
    }
  }

  class Statement {
    sql: string;
    values: Value[];
    constructor(sql: string, values: Value[] = []) {
      this.sql = sql;
      this.values = values;
    }
    bind(...values: unknown[]): Statement {
      return new Statement(this.sql, values.map(plain));
    }
    async all(): Promise<Result> {
      return isRead(this.sql) ? execute(pool, this) : (await write([this]))[0];
    }
    run(): Promise<Result> {
      return this.all();
    }
    async first(column?: string): Promise<unknown> {
      const [row] = (await this.all()).results;
      if (row === undefined) return null;
      return column === undefined ? row : row[column];
    }
  }

  return { prepare: (sql: string) => new Statement(sql), batch: (statements: Bound[]) => write(statements) };
}
