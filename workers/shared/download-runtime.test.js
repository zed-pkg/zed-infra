import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

// Both ingress workers must hit one real SQLite object. Amounts are logical
// reservations, so this sends only a few bytes and never reaches the Internet.
test("registry and CDN serialize shared reservations across Worker boundaries", async t => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const gateway = `
    export default {
      async fetch(request, env) {
        const ip = new URL(request.url).pathname;
        const stub = env.DOWNLOADS.get(env.DOWNLOADS.idFromName(ip));
        return stub.fetch("https://internal/reserve", {
          method: "POST", body: JSON.stringify({
            network: true, anonymous: true, size: 4 * 1024 ** 3
          })
        });
      }
    };`;
  const worker = name => {
    const local = name === "registry";
    return {
      name, modulesRoot: root, compatibilityDate: "2026-08-28",
      modules: [
        { type: "ESModule", path: root + name + "-test.js",
          contents: gateway + (local ? 'export { DownloadBudget } from "./registry-proxy/src/budget.js";' : "") },
        ...(local ? [{ type: "ESModule", path: root + "registry-proxy/src/budget.js" }] : []),
      ],
      durableObjects: {
        DOWNLOADS: { className: "DownloadBudget", useSQLite: true, ...(local ? {} : { scriptName: "registry" }) },
      },
    };
  };
  const mf = new Miniflare(convertV4MiniflareOptions({ workers: [worker("registry"), worker("cdn")] }));
  t.after(() => mf.dispose());
  const registry = await mf.getWorker("registry");
  const cdn = await mf.getWorker("cdn");
  const url = "https://example.invalid/192.0.2.11";
  const pair = await Promise.all([registry.fetch(url), cdn.fetch(url)]);
  assert.deepEqual(pair.map(r => r.status).sort(), [204, 429]);
  assert.ok(Number(pair.find(r => r.status === 429).headers.get("retry-after")) > 0);
  assert.equal((await cdn.fetch("https://example.invalid/192.0.2.12")).status, 204);
});
