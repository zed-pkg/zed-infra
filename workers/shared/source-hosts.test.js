import assert from "node:assert/strict";
import test from "node:test";

import { brandLogo, hostsLogo, zedLogo } from "../accounts/src/logos.js";
import { SOURCE_HOSTS, sourceHosts } from "./source-hosts.js";

test("the hosts of a repository and its mirrors", () => {
  assert.deepEqual(sourceHosts("https://github.com/acme/http"), ["github"]);
  assert.deepEqual(sourceHosts("git@github.com:acme/http.git"), ["github"]);
  assert.deepEqual(sourceHosts("https://git.acme.test/http"), ["git"]);
  assert.deepEqual(sourceHosts("https://github.com.evil.test/http"), ["git"]);
  for (const none of [undefined, null, "", "x"]) assert.deepEqual(sourceHosts(none), []);
  const mirrors = [
    { kind: "github-release", repository: "https://codeberg.org/acme/http" },
    { kind: "object-store", url: "https://cdn.acme.test", alternate_urls: ["https://gitlab.com/acme/http"] },
    { kind: "directory" },
    null,
  ];
  assert.deepEqual(sourceHosts("https://bitbucket.org/acme/http", mirrors), ["gitlab", "bitbucket", "codeberg"]);
});

test("every set of hosts has a picture of its own", () => {
  const sets = Array.from({ length: 2 ** SOURCE_HOSTS.length }, (_, bits) => SOURCE_HOSTS.filter((_host, n) => bits & (1 << n)));
  assert.equal(sets.length, 512);
  const pictures = sets.map((hosts) => hostsLogo(hosts, 24));
  assert.equal(new Set(pictures).size, sets.length);
  assert.equal(pictures[0], zedLogo(24));
  sets.forEach((hosts, n) => {
    assert.ok(!/undefined|NaN/.test(pictures[n]), hosts.join());
    if (hosts.length) assert.equal(pictures[n].match(/<path /g).length, hosts.length);
    for (const [, x, y, side] of pictures[n].matchAll(/<svg x="([^"]+)" y="([^"]+)" width="([^"]+)"/g)) {
      assert.ok(x >= 0 && y >= 0 && +x + +side <= 24 && +y + +side <= 24, hosts.join());
    }
  });
});

test("a reserved name finds its logo however it is written", () => {
  assert.equal(brandLogo("red-hat"), "/brands/redhat.svg");
  assert.equal(brandLogo("microsoft"), "/brands/microsoft.webp");
  assert.equal(brandLogo("nobody-knows-it"), null);
});
