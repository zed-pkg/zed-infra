/**
 * Copies of the version documents, the objects under `metadata/` in the
 * bucket of package files. Signatures, mirrors, dependencies and who published
 * a version are only there, so the database cannot bring them back.
 *
 * A copy is named after the document and its etag, and never replaced. So a
 * document that somebody damages gets a second copy beside the good one.
 */
const SOURCE = "metadata/";
const PREFIX = "documents/";
/** Copies in one run. Each takes two requests, and a run may make 1,000. */
const MOST = 300;

async function* objects(bucket, prefix) {
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor });
    yield* page.objects;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

const copyOf = ({ key, etag }) => `${PREFIX}${key}/${etag}`;

/** Answers `{ copied, left }`. The next run copies what is left. */
export async function copyDocuments({ ARTIFACTS, BACKUPS }, most = MOST) {
  const stored = new Set();
  for await (const { key } of objects(BACKUPS, PREFIX)) stored.add(key);
  let copied = 0;
  let left = 0;
  for await (const listed of objects(ARTIFACTS, SOURCE)) {
    if (stored.has(copyOf(listed))) continue;
    if (copied === most) {
      left += 1;
      continue;
    }
    const document = await ARTIFACTS.get(listed.key);
    if (document === null) continue;
    // Withdrawing a version may have replaced it since it was listed.
    const { customMetadata, httpMetadata } = document;
    await BACKUPS.put(copyOf(document), document.body, { customMetadata, httpMetadata });
    copied += 1;
  }
  return { copied, left };
}
