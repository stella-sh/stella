import { open, type FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import zlib from "node:zlib";

const deflateRaw = promisify(zlib.deflateRaw);

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EXTRA = 0x0001;
const UNICODE_PATH_EXTRA = 0x7075;
const UTF8_FLAG = 0x0800;
const ENCRYPTED_FLAG = 0x0001;
const STORED = 0;
const DEFLATED = 8;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;
/** The end record (22 bytes) plus the longest comment it can carry. */
const MAX_TAIL = 22 + U16_MAX;

// Names without the UTF-8 flag are IBM code page 437, as every ZIP tool writes them.
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";

const decodeCp437 = (bytes: Uint8Array) => {
  let out = "";
  for (const byte of bytes) out += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH[byte - 0x80];
  return out;
};

export type ZipEntry = {
  name: string;
  directory: boolean;
  /** 0 stored, 8 deflated; other methods are listed but can't be read. */
  method: number;
  encrypted: boolean;
  crc32: number;
  compressedSize: number;
  size: number;
  modified: Date;
  offset: number;
};

const dosDate = (time: number, date: number) =>
  new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);

const readAt = async (file: FileHandle, position: number, length: number): Promise<Buffer> => {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(buffer, read, length - read, position + read);
    if (bytesRead === 0) throw new Error("ZIP archive is truncated");
    read += bytesRead;
  }
  return buffer;
};

const u64 = (buffer: Buffer, at: number) => {
  const value = buffer.readBigUInt64LE(at);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ZIP archive offset out of range");
  return Number(value);
};

type Directory = { offset: number; size: number; entries: number };

async function findCentralDirectory(file: FileHandle, fileSize: number): Promise<Directory> {
  const tailLength = Math.min(fileSize, MAX_TAIL);
  const tailStart = fileSize - tailLength;
  const tail = await readAt(file, tailStart, tailLength);
  let end = -1;
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail.readUInt32LE(at) === END_OF_CENTRAL_DIRECTORY && at + 22 + tail.readUInt16LE(at + 20) <= tail.length) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("Not a ZIP archive");
  const directory = { entries: tail.readUInt16LE(end + 10), size: tail.readUInt32LE(end + 12), offset: tail.readUInt32LE(end + 16) };
  if (directory.entries !== U16_MAX && directory.size !== U32_MAX && directory.offset !== U32_MAX) return directory;
  const locatorAt = tailStart + end - 20;
  if (locatorAt < 0) return directory;
  const locator = await readAt(file, locatorAt, 20);
  if (locator.readUInt32LE(0) !== ZIP64_LOCATOR) return directory;
  const record = await readAt(file, u64(locator, 8), 56);
  if (record.readUInt32LE(0) !== ZIP64_END_OF_CENTRAL_DIRECTORY) throw new Error("ZIP64 end record is missing");
  return { entries: u64(record, 32), size: u64(record, 40), offset: u64(record, 48) };
}

function parseEntry(directory: Buffer, at: number): { entry: ZipEntry; next: number } {
  if (directory.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error("ZIP central directory is corrupt");
  const madeBy = directory.readUInt16LE(at + 4) >> 8;
  const flags = directory.readUInt16LE(at + 8);
  const nameLength = directory.readUInt16LE(at + 28);
  const extraLength = directory.readUInt16LE(at + 30);
  const commentLength = directory.readUInt16LE(at + 32);
  const attributes = directory.readUInt32LE(at + 38);
  const rawName = directory.subarray(at + 46, at + 46 + nameLength);
  let name = flags & UTF8_FLAG ? rawName.toString("utf8") : decodeCp437(rawName);
  let compressedSize = directory.readUInt32LE(at + 20);
  let size = directory.readUInt32LE(at + 24);
  let offset = directory.readUInt32LE(at + 42);
  const extra = directory.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);
  for (let field = 0; field + 4 <= extra.length; ) {
    const id = extra.readUInt16LE(field);
    const length = extra.readUInt16LE(field + 2);
    const data = extra.subarray(field + 4, field + 4 + length);
    if (id === ZIP64_EXTRA) {
      let read = 0;
      const next = () => (read + 8 <= data.length ? u64(data, (read += 8) - 8) : undefined);
      if (size === U32_MAX) size = next() ?? size;
      if (compressedSize === U32_MAX) compressedSize = next() ?? compressedSize;
      if (offset === U32_MAX) offset = next() ?? offset;
    } else if (id === UNICODE_PATH_EXTRA && !(flags & UTF8_FLAG) && data.length > 5 && data[0] === 1 && data.readUInt32LE(1) === zlib.crc32(rawName)) {
      name = data.subarray(5).toString("utf8");
    }
    field += 4 + length;
  }
  // MS-DOS, OS/2, NTFS and VFAT keep the directory bit in the low byte; Unix keeps st_mode in the high half.
  const dosDirectory = [0, 6, 10, 11, 14].includes(madeBy) && (attributes & 0x10) !== 0;
  const unixDirectory = madeBy === 3 && ((attributes >>> 16) & 0o170000) === 0o040000;
  return {
    entry: {
      name,
      directory: name.endsWith("/") || dosDirectory || unixDirectory,
      method: directory.readUInt16LE(at + 10),
      encrypted: (flags & ENCRYPTED_FLAG) !== 0,
      crc32: directory.readUInt32LE(at + 16),
      compressedSize,
      size,
      modified: dosDate(directory.readUInt16LE(at + 12), directory.readUInt16LE(at + 14)),
      offset,
    },
    next: at + 46 + nameLength + extraLength + commentLength,
  };
}

export async function readZipEntries(filePath: string): Promise<ZipEntry[]> {
  const file = await open(filePath, "r");
  try {
    const { size: fileSize } = await file.stat();
    const directory = await findCentralDirectory(file, fileSize);
    if (directory.offset + directory.size > fileSize) throw new Error("ZIP central directory is out of range");
    const records = await readAt(file, directory.offset, directory.size);
    const entries: ZipEntry[] = [];
    for (let at = 0; entries.length < directory.entries && at + 46 <= records.length; ) {
      const { entry, next } = parseEntry(records, at);
      entries.push(entry);
      at = next;
    }
    return entries;
  } finally {
    await file.close();
  }
}

const dosTime = (date: Date) => {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
};

type Written = { name: Buffer; utf8: boolean; method: number; time: number; date: number; crc32: number; compressedSize: number; size: number; offset: number };

export class ZipFileWriter {
  private readonly written: Written[] = [];
  private position = 0;

  private constructor(private readonly file: FileHandle) {}

  static async create(filePath: string, options: { flag?: string; mode?: number } = {}): Promise<ZipFileWriter> {
    return new ZipFileWriter(await open(filePath, options.flag ?? "w", options.mode ?? 0o644));
  }

  private async write(buffer: Uint8Array) {
    for (let done = 0; done < buffer.length; ) {
      const { bytesWritten } = await this.file.write(buffer, done, buffer.length - done, this.position);
      done += bytesWritten;
      this.position += bytesWritten;
    }
  }

  async add(entryName: string, contents: Uint8Array | string, options: { modified?: Date; level?: number } = {}): Promise<void> {
    const data = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
    const name = Buffer.from(entryName, "utf8");
    const deflated = await deflateRaw(data, { level: options.level ?? 6 });
    const method = deflated.length < data.length ? DEFLATED : STORED;
    const body = method === DEFLATED ? deflated : data;
    const { time, date } = dosTime(options.modified ?? new Date());
    const entry: Written = {
      name,
      utf8: /[^\x20-\x7e]/.test(entryName),
      method,
      time,
      date,
      crc32: zlib.crc32(data),
      compressedSize: body.length,
      size: data.length,
      offset: this.position,
    };
    if (this.written.length >= U16_MAX || this.position + 30 + name.length + body.length >= U32_MAX) throw new Error("ZIP archive is too large");
    const header = Buffer.alloc(30);
    header.writeUInt32LE(LOCAL_HEADER, 0);
    header.writeUInt16LE(method === DEFLATED ? 20 : 10, 4);
    header.writeUInt16LE(entry.utf8 ? UTF8_FLAG : 0, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(entry.crc32, 14);
    header.writeUInt32LE(entry.compressedSize, 18);
    header.writeUInt32LE(entry.size, 22);
    header.writeUInt16LE(name.length, 26);
    await this.write(header);
    await this.write(name);
    await this.write(body);
    this.written.push(entry);
  }

  async close(): Promise<void> {
    try {
      const start = this.position;
      for (const entry of this.written) {
        const header = Buffer.alloc(46);
        header.writeUInt32LE(CENTRAL_HEADER, 0);
        header.writeUInt16LE((3 << 8) | 20, 4);
        header.writeUInt16LE(entry.method === DEFLATED ? 20 : 10, 6);
        header.writeUInt16LE(entry.utf8 ? UTF8_FLAG : 0, 8);
        header.writeUInt16LE(entry.method, 10);
        header.writeUInt16LE(entry.time, 12);
        header.writeUInt16LE(entry.date, 14);
        header.writeUInt32LE(entry.crc32, 16);
        header.writeUInt32LE(entry.compressedSize, 20);
        header.writeUInt32LE(entry.size, 24);
        header.writeUInt16LE(entry.name.length, 28);
        header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
        header.writeUInt32LE(entry.offset, 42);
        await this.write(header);
        await this.write(entry.name);
      }
      const size = this.position - start;
      if (this.position >= U32_MAX) throw new Error("ZIP archive is too large");
      const end = Buffer.alloc(22);
      end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, 0);
      end.writeUInt16LE(this.written.length, 8);
      end.writeUInt16LE(this.written.length, 10);
      end.writeUInt32LE(size, 12);
      end.writeUInt32LE(start, 16);
      await this.write(end);
    } finally {
      await this.file.close();
    }
  }

  async abandon(): Promise<void> {
    await this.file.close().catch(() => undefined);
  }
}
