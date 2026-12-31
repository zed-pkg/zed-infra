/** Small package archives for the tests. */
import { gzipSync } from "node:zlib";

/** One tar entry. `change` may edit the header before its checksum is made. */
export function tarEntry(path, content = "", { type = "0", change = () => {} } = {}) {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(path, 0, 100);
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write(type, 156);
  header.write("ustar\x0000", 257);
  change(header);
  header.fill(" ", 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

export function tarGz(...entries) {
  return new Uint8Array(gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])));
}

/** An ordinary package whose only file has this content. */
export function archive(content) {
  return tarGz(tarEntry("pkg/file.txt", content));
}
