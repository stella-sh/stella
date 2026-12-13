// Publisher only: convert an engine ZIP *after* verifying its signed SHA-256.
// This is deliberately not a general unzipper. If packaging changes, skip the
// delta rather than publish a tar that installs differently from the full ZIP.
import { crc32, inflateRawSync } from "node:zlib";

/** @param {boolean} ok @param {string} what @returns {asserts ok} */
function check(ok, what) {
  if (!ok) throw new Error(`Unsupported engine ZIP: ${what}`);
}

// mac-engine-app.sh, before and after the addition of ANGLE. An exact list
// rules out aliases, traversal, duplicate paths and writes through the link.
/** @type {[string, number][]} */
const macApp = [
  ["Stella.app/", 0o040755],
  ["Stella.app/Contents/", 0o040755],
  ["Stella.app/Contents/_CodeSignature/", 0o040755],
  ["Stella.app/Contents/_CodeSignature/CodeResources", 0o100644],
  ["Stella.app/Contents/MacOS/", 0o040755],
  ["Stella.app/Contents/MacOS/stella-engine", 0o100755],
  ["Stella.app/Contents/Resources/", 0o040755],
  ["Stella.app/Contents/Resources/Stella.icns", 0o100644],
  ["Stella.app/Contents/Info.plist", 0o100644],
];
/** @type {[string, number][]} */
const angle = [
  ["Stella.app/Contents/MacOS/angle", 0o120755],
  ["Stella.app/Contents/Resources/LICENSES.chromium.html.gz", 0o100644],
  ["Stella.app/Contents/Frameworks/", 0o040755],
  ["Stella.app/Contents/Frameworks/libEGL.dylib", 0o100644],
  ["Stella.app/Contents/Frameworks/libGLESv2.dylib", 0o100644],
];

/** @param {string} name @param {number} mode @param {number} size @param {string} link */
function tarHeader(name, mode, size, link) {
  const header = Buffer.alloc(512);
  /** @param {number} offset @param {number} length @param {number} value */
  const octal = (offset, length, value) => header.write(value.toString(8).padStart(length - 1, "0"), offset);
  check(Buffer.byteLength(name) <= 100 && link.length <= 100, "ustar path length");
  header.write(name);
  octal(100, 8, mode & 0o777);
  octal(108, 8, 0); // uid
  octal(116, 8, 0); // gid
  octal(124, 12, size);
  octal(136, 12, 0); // stable mtime across builds and time zones
  header.fill(0x20, 148, 156);
  header.write(link ? "2" : name.endsWith("/") ? "5" : "0", 156);
  header.write(link, 157);
  header.write("ustar\0", 257);
  header.write("00", 263);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

/** @param {Buffer} zip @param {string} platform @returns {Buffer} */
export function engineDeltaTar(zip, platform) {
  check(/^(darwin|linux|win)-(arm64|x64)$/.test(platform), "platform");
  const mac = platform.startsWith("darwin-");
  const win = platform.startsWith("win-");
  const u16 = zip.readUInt16LE.bind(zip);
  const u32 = zip.readUInt32LE.bind(zip);
  const end = zip.length - 22;
  check(end >= 0 && u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0, "end record");
  const count = u16(end + 10);
  const directory = u32(end + 16);
  check(u16(end + 8) === count && directory + u32(end + 12) === end, "central directory");
  // Compress-Archive records no Unix mode. Use the regular file mode that
  // bsdtar gives its Windows .exe (unlike Linux's explicitly executable ELF).
  const app = count === macApp.length ? macApp : [...macApp, ...angle];
  const pending = new Map(mac ? app : win ? [["stella-engine.exe", 0o100644]] : [["stella-engine", 0o100755]]);
  check(count === pending.size, "entry count");

  // Walk both sets of records together. The only extras ditto writes are
  // Info-ZIP Unix timestamps/ownership; names and types have one encoding.
  const blocks = [];
  let central = directory, local = 0, total = 0;
  for (let i = 0; i < count; i++) {
    check(central + 46 <= end && u32(central) === 0x02014b50 && u32(central + 32) === 0, "central record");
    check(local + 30 <= directory && u32(local) === 0x04034b50 && u32(central + 42) === local, "local record");
    const length = u16(central + 28);
    const name = zip.toString("latin1", central + 46, central + 46 + length);
    const mode = pending.get(name);
    check(mode !== undefined && pending.delete(name), "unknown or duplicate path");
    const dir = name.endsWith("/");
    const symlink = mode === 0o120755;
    const attributes = win ? 0 : mode * 65536 + (mac ? 0x4000 : 0);
    check(zip[central + 5] === (win ? 0 : 3) && u32(central + 38) === attributes, `type or mode of ${name}`);
    check(u16(local + 26) === length && zip.toString("latin1", local + 30, local + 30 + length) === name, "local name");
    const extra = central + 46 + length, localExtra = local + 30 + length;
    const hasTimes = mac && !symlink;
    check(u16(central + 30) === (hasTimes ? 12 : 0) && u16(local + 28) === (hasTimes ? 16 : 0), "extra length");
    if (hasTimes) check(u32(extra) === 0x00085855 && u32(localExtra) === 0x000c5855, "Unix extra fields");

    const method = u16(central + 10), flags = u16(central + 8);
    const stored = dir || symlink;
    check(method === (stored ? 0 : 8) && flags === (stored || win ? 0 : mac ? 8 : 2), `compression of ${name}`);
    check(u16(central + 6) === (stored ? 10 : 20), "reader version");
    check(zip.subarray(central + 6, central + 16).equals(zip.subarray(local + 4, local + 14)), "local flags");
    const packed = u32(central + 20), size = u32(central + 24);
    const start = localExtra + u16(local + 28), stop = start + packed;
    total += size;
    check(stop <= directory && total <= 512 * 1024 * 1024 && (dir ? size === 0 : size > 0), `size of ${name}`);
    // ditto streams compressed members, writing CRC and sizes in a signed
    // data descriptor after each one rather than in the local header.
    const descriptor = flags === 8;
    if (descriptor) {
      check(u32(stop) === 0x08074b50 && zip.subarray(local + 14, local + 26).every((b) => b === 0), "data descriptor");
    }
    const sizes = descriptor ? stop + 4 : local + 14;
    check(zip.subarray(sizes, sizes + 12).equals(zip.subarray(central + 16, central + 28)), "local sizes and CRC");
    local = stop + (descriptor ? 16 : 0);
    central = extra + u16(central + 30);

    let body = zip.subarray(start, stop);
    if (!stored) {
      // @types/node lacks the info:true overload (it returns more than just the buffer).
      const result = /** @type {unknown} */ (inflateRawSync(body, { info: true, maxOutputLength: size }));
      const { buffer, engine } = /** @type {{buffer: Buffer, engine: {bytesWritten: number}}} */ (result);
      check(engine.bytesWritten === packed, `compressed length of ${name}`);
      body = buffer;
    }
    check(body.length === size && crc32(body) === u32(sizes), `contents of ${name}`);
    const link = symlink ? body.toString("latin1") : "";
    if (symlink) check(link === "../Frameworks", "ANGLE link");
    blocks.push(tarHeader(name, mode, symlink ? 0 : size, link));
    if (!symlink) blocks.push(body, Buffer.alloc((512 - size % 512) % 512));
  }
  check(local === directory && central === end, "trailing records");
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}