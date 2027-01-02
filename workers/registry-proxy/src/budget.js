// One SQLite-backed Durable Object per network or verified installation.
// A synchronous transaction prevents concurrent requests spending the same bytes.
export class DownloadBudget {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const { network, anonymous, size } = await request.json();
    if (!Number.isSafeInteger(size) || size < 0) return new Response(null, { status: 400 });
    const now = Math.floor(Date.now() / 1000);
    const day = Math.floor(now / 86400);
    const hour = Math.floor(now / 3600);
    const retry = this.storage.transactionSync(() => {
      const db = this.storage.kv;
      const previous = db.get("usage");
      const bytes = previous?.day === day ? previous.bytes : 0;
      const count = previous?.hour === hour ? previous.count : 0;
      const unsignedBytes = previous?.day === day ? previous.unsignedBytes : 0;
      const unsignedCount = previous?.hour === hour ? previous.unsignedCount : 0;
      if (anonymous && unsignedBytes + size > 6 * 1024 ** 3) return 86400 - now % 86400;
      if (anonymous && unsignedCount >= 1500) return 3600 - now % 3600;
      if (bytes + size > (network ? 50 : 10) * 1024 ** 3) return 86400 - now % 86400;
      if (count >= (network ? 30000 : 2000)) return 3600 - now % 3600;
      db.put("usage", {
        day, hour, bytes: bytes + size, count: count + 1,
        unsignedBytes: unsignedBytes + (anonymous ? size : 0),
        unsignedCount: unsignedCount + (anonymous ? 1 : 0),
      });
      return 0;
    });
    if (retry) return new Response(null, { status: 429, headers: { "retry-after": String(retry) } });
    if (await this.storage.getAlarm() === null) await this.storage.setAlarm((day + 2) * 86400000);
    return new Response(null, { status: 204 });
  }

  async alarm() {
    const last = this.storage.kv.get("usage");
    if (last && last.day >= Math.floor(Date.now() / 86400000)) {
      await this.storage.setAlarm((last.day + 2) * 86400000);
    } else {
      await this.storage.deleteAll();
    }
  }
}
