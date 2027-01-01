// Rehearsal only. Each revision is assigned by the authoritative writer in its
// transaction. This adapter never scans an account table or trusts an implicit visibility.
import assert from "node:assert/strict";

export function eventValues(e) {
  assert.deepEqual(Object.keys(e).sort(), ["digest", "name", "org", "revision", "size", "state", "version", "visibility"]);
  assert.equal(e.visibility, "public");
  for (const part of [e.org, e.name, e.version]) assert.ok(typeof part === "string" && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,213}$/.test(part));
  assert.ok(Number.isSafeInteger(e.revision) && e.revision > 0);
  assert.ok(["listed", "yanked", "removed"].includes(e.state));
  if (e.state === "removed") {
    assert.equal(e.digest, null);
    assert.equal(e.size, null);
  } else {
    assert.match(e.digest, /^[a-f0-9]{64}$/);
    assert.ok(Number.isSafeInteger(e.size) && e.size >= 0);
  }
  return [e.org, e.name, e.version, e.revision, e.state, e.digest, e.size];
}

// A transaction per delivery batch. Identical retries and older events are harmless.
// Equal revisions with different content or resurrection of a removal stop the batch.
export async function receive(client, events) {
  assert.ok(events.length > 0 && events.length <= 100);
  const rows = events.map(eventValues);
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '10s'");
    for (const values of rows) {
      const changed = await client.query(`INSERT INTO zpkg_shadow.versions AS v
        (org,name,version,revision,state,digest,size_bytes) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (org,name,version) DO UPDATE SET revision=excluded.revision,
          state=excluded.state, digest=excluded.digest, size_bytes=excluded.size_bytes
        WHERE v.revision < excluded.revision AND (excluded.state='removed' OR
          (v.state <> 'removed' AND v.digest=excluded.digest AND v.size_bytes=excluded.size_bytes))`, values);
      if (changed.rowCount) continue;
      const { rows: [old] } = await client.query(`SELECT revision, state, digest, size_bytes FROM zpkg_shadow.versions
        WHERE org=$1 AND name=$2 AND version=$3 FOR UPDATE`, values.slice(0, 3));
      if (Number(old.revision) > values[3]) continue;
      assert.ok(Number(old.revision) === values[3] && old.state === values[4] && old.digest === values[5] &&
        old.size_bytes === (values[6] == null ? null : String(values[6])), "conflicting version event");
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Only for a separate, rebuildable public D1 database after transfer of write ownership.
export const upsert = `INSERT INTO public_version(org,name,version,revision,state,digest,size_bytes)
  VALUES(?,?,?,?,?,?,?)
  ON CONFLICT(org,name,version) DO UPDATE SET revision=excluded.revision,
    state=excluded.state, digest=excluded.digest, size_bytes=excluded.size_bytes
  WHERE excluded.revision >= public_version.revision`;

export async function project(db, events) {
  assert.ok(events.length > 0 && events.length <= 100);
  const rows = events.map(eventValues);
  return db.batch(rows.map(row => db.prepare(upsert).bind(...row)));
}
