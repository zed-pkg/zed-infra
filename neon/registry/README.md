# The registry database on Neon

`schema.sql` is the whole desired state. Change it by editing it, and let [dpm](https://github.com/declarative-migrations/declarative-postgres-migrate.rs) write the SQL that gets a database there. Nothing here is in production: every Worker still uses D1.

## Where things live after the move

| | |
|---|---|
| Neon, primary | Every write, and every read that decides something: sign-in, sessions, tokens, members, limits |
| Neon, read replica | Searches and reports. It can be a little behind, so nothing that decides who may do what |
| D1 | A copy of public orgs, packages and versions, which can be made again at any time |
| R2 | Package files and version documents. R2 decides which versions exist, so the Durable Object `OrgLock` stays |

## One code base on both

`workers/shared/postgres.ts` has the part of D1's interface that the Workers use. So the same statements run on D1 until the move and on PostgreSQL after it. Write SQL that both accept:

- name the columns in `ON CONFLICT (...) DO UPDATE`, and do not use `INSERT OR REPLACE`;
- write `CROSS JOIN` for a join without `ON`, and only then: with it, the condition goes into `WHERE`;
- put a comparison into a number column with `CASE WHEN ... THEN 1 ELSE 0 END`;
- compare a number that stands for yes or no: `?4 = 1`, not only `?4`.

D1 runs one write at a time, and many statements count rows before they insert. On PostgreSQL every write and every batch is a `SERIALIZABLE` transaction that runs again when two collide. In a trial without that, 32 of 40 uploads at once passed a limit of 5. The adapter's test starts 20 at once, and 5 succeed.

`versions.rowid` takes the place of D1's own, because `/v1/changes` and the copy job on GitHub follow it. A trigger hands it out under a lock, so nobody reading the feed misses a version that commits late. Keep the numbers when you copy the rows.

`orgs`, `packages` and `versions` have a `rev` that grows with each change, and a trigger writes the change to `cache_outbox` in the same transaction. Whoever fills the copy in D1 writes a row only if its `rev` is higher, and then deletes the outbox row. So late and repeated deliveries do no harm.

## Changing the schema

Until the move, a change needs a D1 migration in `workers/registry-db/migrations` and the same change here. `workers/tests/postgres.test.ts` fails if a table or column is missing.

```sh
dpm diff   --source-sql neon/registry/schema.sql --target "$DIRECT_URL" --shadow "$SHADOW_URL" > plan.sql
dpm verify --source-sql neon/registry/schema.sql --target "$DIRECT_URL" --shadow "$SHADOW_URL"
```

Read `plan.sql`, try it on a Neon branch of production, and only then apply it. Use the direct address, without `-pooler`. dpm comments out what would lose data. It does not do these, so they need steps of their own:

- roles and grants. `roles.sql` lets the Workers read and write rows, but not change the schema, the log or the reserved names. Make the role with SQL, as `CREATE ROLE registry_app NOLOGIN PASSWORD '<random>'`, run `roles.sql`, give it a new password with `neon roles reset-password`, and then `ALTER ROLE registry_app LOGIN`. Run `roles.sql` again whenever a table is added;
- rows, such as the reserved names and any backfill;
- D1, which keeps Wrangler's migrations.

## Tests

```sh
cd workers
export PG_TEMPLATE=registry_template   # and PGHOST, PGUSER
node tests/postgres-template.ts
node --test tests/postgres.test.ts tests/copy-to-postgres.test.ts
node --import ./tests/on-postgres.ts --test tests/accounts.test.mjs
```

The last one runs a suite that was written for D1, with the Workers on PostgreSQL. CI does all of this on PostgreSQL 18.

## The move

1. Create the role, the Hyperdrive configuration with caching off, and the schema on a branch of the Neon project. Run the suites against it.
2. Export D1 (`npx wrangler d1 export <database> --remote --output registry.sql`), and copy it into an empty database on a branch:

   ```sh
   node workers/scripts/copy-to-postgres.ts registry.sql "$DIRECT_URL"
   ```

   It keeps the copy only if every row is the same, and `--compare` compares again later. An export leaves out the row numbers. So check that `SELECT count(*), max(rowid) FROM versions` gives the same two numbers in D1 as the script prints, and that they are equal. If they are not, versions would get other numbers and followers of `/v1/changes` could miss some. The export holds personal data and hashes of secrets: delete it afterwards.
3. Stop writes, copy again, compare again, and switch the Workers over. Publishing and sign-in pause for this; installs from a lockfile do not, because they need only R2.
4. Keep D1 as it was for a while. Going back means stopping writes and copying the newer rows back, so decide within the first hours.

The hourly jobs finish transfers and moves. They must never run against both databases at once.
