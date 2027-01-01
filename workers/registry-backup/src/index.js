/**
 * Daily copy of the registry database, as gzipped JSON lines.
 *
 * Children are read before parents. Pages can see different commits.
 * This is a logical export, so verify the restored data before cutover. `sessions` and `account_proofs` are left out, because people can sign
 * in again, and so are `uploads`, which only counts the last days, `signups`,
 * `passkey_challenges` and `cli_requests`, which last some minutes, `domain_codes` and `email_codes`, which last a day, and `reserved_orgs`,
 * `package_vectors` and `version_scans`, which are made again.
 */
export const TABLES = ["org_keys", "org_codes", "org_transfers", "package_moves", "versions", "audit_log", "tokens", "org_members", "packages", "orgs", "icons", "identity_emails", "held_emails", "identities", "passkeys", "recovery_codes", "authenticators", "usernames", "users"];

const FORMAT = 1;
const PAGE = 500;
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const PREFIX = "d1/";

async function* lines(db, at) {
  yield { format: FORMAT, at };
  const counts = {};
  for (const table of TABLES) {
    counts[table] = 0;
    for (let after = 0; ; ) {
      const { results } = await db
        .prepare(`SELECT rowid AS _rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`)
        .bind(after)
        .all();
      for (const { _rowid, ...row } of results) {
        after = _rowid;
        counts[table] += 1;
        yield { table, row };
      }
      if (results.length < PAGE) break;
    }
  }
  // Without this last line a copy is incomplete.
  yield { counts };
}

export async function backUp(env, now) {
  const at = new Date(now).toISOString();
  const source = lines(env.DB, at);
  const encoder = new TextEncoder();
  const text = new ReadableStream({
    async pull(controller) {
      const { done, value } = await source.next();
      if (done) controller.close();
      else controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
    },
  });
  const body = await new Response(text.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const key = `${PREFIX}${at.slice(0, 10)}/${at}.jsonl.gz`;
  const sha256 = await crypto.subtle.digest("SHA-256", body);
  const stored = await env.BACKUPS.put(key, body, { sha256, httpMetadata: { contentType: "application/gzip" } });
  if (!stored || stored.size !== body.byteLength) throw new Error("backup write was not confirmed");
  const check = await env.BACKUPS.head(key);
  if (!check || check.etag !== stored.etag || check.size !== body.byteLength) {
    throw new Error("backup verification failed before retention");
  }

  // Only after a new copy is stored, so a broken backup never uses up the old ones.
  let cursor;
  do {
    const page = await env.BACKUPS.list({ prefix: PREFIX, cursor });
    const old = page.objects.filter(({ key }) => {
      const match = /^d1\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\.jsonl\.gz$/.exec(key);
      return match && match[2].startsWith(match[1]) && now - Date.parse(match[2]) > KEEP_MS;
    });
    if (old.length) await env.BACKUPS.delete(old.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return key;
}

export default {
  async scheduled(event, env) {
    console.log(`stored ${await backUp(env, event.scheduledTime)}`);
  },
};
