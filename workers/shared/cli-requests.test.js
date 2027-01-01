import assert from "node:assert/strict";
import test from "node:test";

import { networkOf, parseCode } from "./cli-requests.js";

test("an IPv6 connection counts as one, and an IPv4 address by itself", () => {
  for (const same of ["2001:db8:0:1::5", "2001:0DB8::1:0:0:0:9", "2001:db8:0:1:a:b:c:d"]) assert.equal(networkOf(same), "2001:db8:0:1");
  assert.equal(networkOf("::1"), "0:0:0:0");
  assert.equal(networkOf("192.0.2.7"), "192.0.2.7");
  assert.equal(networkOf(""), "");
});

test("a code can be typed in any way that keeps its letters", () => {
  for (const typed of ["BCDF-GHJK", "bcdfghjk", " bcdf ghjk "]) assert.equal(parseCode(typed), "BCDF-GHJK");
  for (const typed of ["", null, "BCDF-GHJ", "ABCD-FGHJ", "BCDF-GHJKL"]) assert.equal(parseCode(typed), null);
});
