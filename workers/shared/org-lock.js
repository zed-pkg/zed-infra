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
 */

/** Longer than any work under it. After a crash, the org is free again after this. */
const LEASE_MS = 30_000;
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
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const { action, id, kind } = await request.json().catch(() => null) ?? {};
    if (!["acquire", "release"].includes(action) || !["shared", "exclusive"].includes(kind) ||
        typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
      return new Response(null, { status: 400 });
    }
    const kept = (await this.storage.get("holders")) ?? [];
    if (kept.some((holder) => holder.id === id && holder.kind !== kind && holder.until > Date.now())) {
      return new Response(null, { status: 409 });
    }
    const others = kept.filter((holder) => holder.until > Date.now() && holder.id !== id);
    const free = kind === "shared" ? others.every((holder) => holder.kind === "shared") : others.length === 0;
    const held = action === "acquire" && free;
    const holders = held ? [...others, { id, kind, until: Date.now() + LEASE_MS }] : others;
    if (holders.length > 0) await this.storage.put("holders", holders);
    else await this.storage.delete("holders");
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
    if (!response.ok) throw new Error("org lock request failed");
    return (await response.json()).held === true;
  };
  let held = false;
  for (let n = 0; !held && n < TRIES; n += 1) {
    if (n > 0) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    held = await ask("acquire");
  }
  if (!held) return BUSY;
  try {
    return await work();
  } finally {
    await ask("release").catch((error) => console.error("the lock will run out by itself", error));
  }
}
