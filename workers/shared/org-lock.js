/**
 * One lock for each org, so that an org cannot change hands between two steps
 * of a publish. D1 is one database and each handover is one transaction there,
 * but a version is also a file in R2, and no transaction covers both.
 *
 * Publishing and withdrawing take it "shared", so they do not wait for each
 * other. A handover takes it "exclusive".
 *
 * The lock only closes that gap. Who may do what is still decided in D1, by
 * the work itself while it holds the lock.
 *
 * Work may take as long as it needs, because `withOrgLock` renews the lock
 * until it is done. A Worker that cannot reach the lock can still lose it
 * without noticing, so D1 also has the last word on what a publish records.
 */

/** Not a limit for the work. After a crash nobody renews, and the org is free again after this. */
const LEASE_MS = 30_000;
/** Two renewals in a row may fail or get no answer before the lock runs out. */
const RENEW_MS = 9_000;
/** How long finished work waits for each answer of the lock. */
const ANSWER_MS = 2_500;
const TRIES = 10;
const PAUSE_MS = 400;

/** What `withOrgLock` returns when others kept the lock. Nothing was done. */
export const BUSY = Symbol("the org is busy");

/**
 * The Durable Object. Cloudflare runs one for each org name in the whole
 * world, and lets in no other request while it waits for its storage. It is in
 * the registry Worker. It extends nothing, because the tests load it in Node.
 */
export class OrgLock {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const { action, id, kind } = await request.json();
    const kept = (await this.storage.get("holders")) ?? [];
    const others = kept.filter((holder) => holder.until > Date.now() && holder.id !== id);
    const free = kind === "shared" ? others.every((holder) => holder.kind === "shared") : others.length === 0;
    const held = action === "acquire" && free;
    const holders = held ? [...others, { id, kind, until: Date.now() + LEASE_MS }] : others;
    if (holders.length > 0) await this.storage.put("holders", holders);
    else await this.storage.deleteAll();
    return Response.json({ held });
  }
}

/** Do `work` while holding the lock of `org`, and return what it returns, or BUSY. */
export async function withOrgLock(env, org, kind, work) {
  const id = crypto.randomUUID();
  const ask = async (action) => {
    // A failed object cannot be used again, so each question gets a new one.
    const lock = env.ORG_LOCK.get(env.ORG_LOCK.idFromName(org));
    const response = await lock.fetch("https://org-lock/", { method: "POST", body: JSON.stringify({ action, id, kind }) });
    return (await response.json()).held;
  };
  let held = false;
  for (let n = 0; !held && n < TRIES; n += 1) {
    if (n > 0) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    held = await ask("acquire");
  }
  if (!held) return BUSY;
  // Asking again with the same id makes the lock last longer. One that gets no
  // answer does not stop the next one.
  const renewals = new Set();
  const renew = async () => {
    try {
      if (!(await ask("acquire"))) console.error("lost the lock of", org);
    } catch (error) {
      console.error("could not renew the lock of", org, error);
    }
  };
  const timer = setInterval(() => {
    const renewal = renew().finally(() => renewals.delete(renewal));
    renewals.add(renewal);
  }, RENEW_MS);
  try {
    return await work();
  } finally {
    clearInterval(timer);
    // The work is done, so a lock that does not answer must not hold up its
    // result. A renewal that arrives after the release takes the lock again,
    // for LEASE_MS at most, so the release waits for those under way.
    await atMost(ANSWER_MS, Promise.all(renewals));
    await atMost(ANSWER_MS, ask("release").catch((error) => console.error("the lock will run out by itself", error)));
  }
}

/** Wait for this, but not longer than `ms`. */
async function atMost(ms, promise) {
  let limit;
  await Promise.race([promise, new Promise((resolve) => { limit = setTimeout(resolve, ms); })]);
  clearTimeout(limit);
}
