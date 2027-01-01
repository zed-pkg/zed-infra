import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { isPacked, MAX_UNPACKED_BYTES, packFiles, readArchive, withoutTopFolder } from "./archive-files.js";
import { manifestProblem } from "./artifact-manifest.js";
import { tarEntry, tarGz, zip } from "../tests/archive.mjs";

const paths = (bytes) => readArchive(bytes).map(({ path }) => path);
const file = (path, text = path, executable = false) => ({ path, data: new TextEncoder().encode(text), executable });
const plain = (files) => files.map(({ path, data, executable }) => ({ path, text: new TextDecoder().decode(data), executable }));

/** A folder that is gone after the test. */
function folder(t) {
  const path = mkdtempSync(join(tmpdir(), "zpkg-archive-"));
  t.after(() => rmSync(path, { recursive: true }));
  return path;
}

test("files come back the way they were packed, also with long names", async () => {
  const long = `${"deep/".repeat(40)}ünï.txt`;
  const files = [file("b.sh", "run", true), file(long), file("a", ""), file("x".repeat(97), "y".repeat(513))];
  const packed = await packFiles(files);
  assert.deepEqual(await packFiles([...files].reverse()), packed, "the order does not matter");
  const read = withoutTopFolder(readArchive(packed));
  const byPath = (list) => plain(list).sort((a, b) => (a.path < b.path ? -1 : 1));
  assert.deepEqual(byPath(read), byPath(files));
  assert.equal(await manifestProblem(packed, "@a.b.c"), null, "the strict reader accepts it");
});

test("other programs read what we pack", async (t) => {
  const at = folder(t);
  const long = `${"d/".repeat(60)}f.txt`;
  writeFileSync(join(at, "p.tgz"), await packFiles([file("run.sh", "#!/bin/sh\n", true), file(long, "deep")]));
  execFileSync("tar", ["-xzf", "p.tgz"], { cwd: at });
  assert.equal(readFileSync(join(at, "pkg", long), "utf8"), "deep");
  const listing = execFileSync("tar", ["-tvzf", "p.tgz"], { cwd: at, encoding: "utf8" });
  assert.match(listing, /-rwxr-xr-x.*pkg\/run\.sh/);
});

test("the one folder around everything goes away, and only that one", () => {
  const strip = (...names) => withoutTopFolder(names.map((name) => file(name))).map(({ path }) => path);
  assert.deepEqual(strip("http-1.0/a", "http-1.0/src/b"), ["a", "src/b"]);
  assert.deepEqual(strip("src/a", "b"), ["src/a", "b"]);
  assert.deepEqual(strip("a/b/c"), ["b/c"]);
  assert.deepEqual(strip("only"), ["only"]);
  assert.equal(isPacked([file("pkg/.zpkg.toml"), file("pkg/a")]), true);
  assert.equal(isPacked([file("pkg/.zpkg.toml"), file("b")]), false);
  assert.equal(isPacked([file("pkg/a")]), false);
});

test("a download from GitHub is read, without what systems leave behind", () => {
  const bytes = tarGz(
    tarEntry("pax_global_header", "52 comment=0123456789012345678901234567890123456789\n", { type: "g" }),
    tarEntry("t-1/", "", { type: "5" }),
    tarEntry("pax", "19 path=t-1/ü.txt\n", { type: "x" }),
    tarEntry("t-1/short", "x"),
    tarEntry("long", `t-1/${"n".repeat(120)}\0`, { type: "L" }),
    tarEntry("t-1/cut", "x"),
    ...[".DS_Store", "._a", ".git/config", "sub/.git/HEAD", "__MACOSX/a"].map((name) => tarEntry(`t-1/${name}`, "x")),
    tarEntry("t-1/.gitignore", "x"),
  );
  assert.deepEqual(paths(bytes), ["t-1/ü.txt", `t-1/${"n".repeat(120)}`, "t-1/.gitignore"]);
});

test("a zip by another program is read", (t) => {
  const at = folder(t);
  const make = "import zipfile,sys\nz=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)\nz.comment=b'made by hand'\nz.writestr('p/','')\nz.writestr('p/a.txt','hello'*99)\n"
    + "i=zipfile.ZipInfo('p/run');i.create_system=3;i.external_attr=0o100755<<16;i.extra=b'\\x99\\x99\\x02\\x00ab';z.writestr(i,'x')\n";
  execFileSync("python3", ["-c", make, join(at, "z.zip")]);
  const [a, run] = plain(readArchive(new Uint8Array(readFileSync(join(at, "z.zip")))));
  assert.deepEqual([a.path, a.text, a.executable], ["p/a.txt", "hello".repeat(99), false]);
  assert.deepEqual([run.path, run.text, run.executable], ["p/run", "x", true]);
});

test("unsafe, strange and damaged archives are refused", () => {
  for (const [bytes, why] of [
    [new TextEncoder().encode("hello"), /neither/],
    [tarGz(tarEntry("../a", "x")), /unsafe name/],
    [tarGz(tarEntry("/etc/passwd", "x")), /unsafe name/],
    [tarGz(tarEntry("a\\b", "x")), /unsafe name/],
    [tarGz(tarEntry("a/../../b", "x")), /unsafe name/],
    [tarGz(tarEntry("a", "x", { type: "2" })), /a is a link/],
    [tarGz(tarEntry("a", "x", { type: "1" })), /a is a link/],
    [tarGz(tarEntry("a", "x"), tarEntry("./a", "y")), /two files with one name/],
    [tarGz(tarEntry("a", "x"), tarEntry("a/b", "y")), /a file and a folder/],
    [tarGz(tarEntry(".DS_Store", "x")), /no files/],
    [tarGz(), /no files/],
    [tarGz(tarEntry("pax", "12 size=999\n", { type: "x" }), tarEntry("a", "x")), /stored in a way/],
    [tarGz(tarEntry("pax", "99 path=a\n", { type: "x" }), tarEntry("a", "x")), /damaged/],
    [tarGz(tarEntry("a", "x").fill(1, 0, 3)), /damaged/],
    [tarGz(tarEntry("a", "x")).subarray(0, 40), /damaged/],
    [new Uint8Array(gzipSync(Buffer.alloc(MAX_UNPACKED_BYTES + 9 * 1024 * 1024))), /unpacks to more/],
    [zip("../a", "x"), /unsafe name/],
    [zip("a", "x", { copies: 2 }), /two files with one name/],
    [zip("a", "x", { method: 12 }), /packed in a way/],
    [zip("a", "x").subarray(0, 30), /damaged/],
  ]) assert.throws(() => readArchive(bytes), (error) => error.constructor.name === "BadArchive" && why.test(error.message), String(why));
});
