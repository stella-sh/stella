import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs, type BigIntStats, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { isCloudWorkspacePath } from "@stella/contracts/cloud-world-paths";
import {
  deviceFileCopyDigestInput,
  deviceFileLinkedPath,
  isLinkedFilePath,
} from "@stella/contracts/device-files";
import {
  LINKED_FILE_CHUNK_BYTES,
  type LinkedFileReadParams,
} from "@stella/contracts/turn-plane/device-requests";

export type LinkedFileScope = {
  stellaDataDir: string;
  baseUrl: string;
  ownerScope: string;
  deviceId: string;
};

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const linkedPathOf = (deviceId: string, sourcePath: string) =>
  deviceFileLinkedPath(sha(deviceFileCopyDigestInput(deviceId, sourcePath)), sourcePath);

// The registry lives outside synced folders, not in chat history or Drive metadata.
// No part of the supplied lookup key is used as a filesystem path.
const grantFile = (scope: LinkedFileScope, linkedPath: string) => {
  const key = sha(JSON.stringify([
    new URL(scope.baseUrl).origin, scope.ownerScope, scope.deviceId, linkedPath,
  ]));
  return path.join(scope.stellaDataDir, "linked-file-grants", key.slice(0, 2), key);
};

// macOS system aliases are the normal spelling of temporary file paths.
const canonical = (value: string) => process.platform === "darwin"
  ? value.replace(/^\/(tmp|var)(?=\/|$)/u, "/private/$1")
  : value;

const shareable = (source: string, data: string): boolean => {
  if (!data || !path.isAbsolute(source) || isCloudWorkspacePath(source)) return false;
  if (source.split(path.sep).includes("..") || /[\u0000-\u001f]/u.test(source)) return false;
  const resolved = canonical(path.resolve(source));
  if (process.platform === "win32" && !/^[a-z]:\\[^:]+$/iu.test(resolved)) return false;
  if (/^\/(?:dev|etc|proc|sys|private\/etc)(?:\/|$)/u.test(resolved)) return false;
  const relative = path.relative(canonical(path.resolve(data)), resolved);
  const inData = !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  const segments = (inData ? relative : resolved).split(path.sep);
  if (inData && !/^(?:outputs|media|attachments|captures|agents|tmp|drive)$/u.test(segments[0]!)) return false;
  if (segments.some((part) => part.startsWith(".") || /^(?:AppData|Library|Keychains)$/iu.test(part))) return false;
  return !/^(?:id_(?:rsa|ed25519|dsa|ecdsa).*|credentials(?:\.json)?|cookies|login data|.*\.(?:pem|p12|pfx|key|kdbx|keychain-db))$/iu.test(path.basename(resolved));
};

const inspect = async (sourcePath: string, data: string) => {
  if (!shareable(sourcePath, data)) return null;
  const stat = await fs.lstat(sourcePath);
  if (!stat.isFile() || stat.nlink !== 1) return null;
  if (await fs.realpath(sourcePath) !== canonical(path.resolve(sourcePath))) return null;
  return stat;
};

export const safeLinkedSource = async (sourcePath: string, stellaDataDir: string): Promise<boolean> =>
  Boolean(await inspect(sourcePath, stellaDataDir).catch(() => null));

const sameFile = (a: Stats, b: Stats) => a.isFile() && b.isFile() &&
  a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
  a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

export const openLinkedSource = async (sourcePath: string, stellaDataDir: string): Promise<FileHandle | null> => {
  const before = await inspect(sourcePath, stellaDataDir).catch(() => null);
  if (!before?.isFile()) return null;
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await fs.open(sourcePath, flags).catch(() => null);
  if (!handle) return null;
  const opened = await handle.stat().catch(() => null);
  const after = await inspect(sourcePath, stellaDataDir).catch(() => null);
  if (opened && after && sameFile(before, opened) && sameFile(opened, after)) return handle;
  await handle.close();
  return null;
};

// Use full-width file IDs and nanosecond change times, not the upload cache's size/mtime pair.
const version = (s: BigIntStats) =>
  [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join(":");

export const registerLinkedFile = async (
  input: LinkedFileScope & { sourcePath: string; stat: Stats },
): Promise<false | "unchanged" | "registered"> => {
  const { sourcePath, stellaDataDir, deviceId, ownerScope, stat } = input;
  const linkedPath = linkedPathOf(deviceId, sourcePath);
  if (!ownerScope || !deviceId || !isLinkedFilePath(linkedPath)) return false;
  try {
    const handle = await openLinkedSource(sourcePath, stellaDataDir);
    if (!handle) return false;
    let record: string;
    try {
      const identity = version(await handle.stat({ bigint: true }));
      if (!sameFile(stat, await handle.stat())) return false;
      record = JSON.stringify({ sourcePath, identity });
    } finally {
      await handle.close();
    }
    const file = grantFile(input, linkedPath);
    if (await fs.readFile(file, "utf8").catch(() => null) === record) return "unchanged";
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}`;
    try {
      await fs.writeFile(temp, record, { flag: "wx", mode: 0o600 });
      await fs.rename(temp, file);
    } finally {
      await fs.unlink(temp).catch(() => undefined);
    }
    return "registered";
  } catch {
    return false;
  }
};

const isRange = (p: Record<string, unknown>): p is LinkedFileReadParams => {
  const { linkedPath, sizeBytes, offset, length } = p;
  return Object.keys(p).length === 4 && typeof linkedPath === "string" && isLinkedFilePath(linkedPath) &&
    typeof sizeBytes === "number" && Number.isSafeInteger(sizeBytes) && sizeBytes >= 0 &&
    typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 &&
    typeof length === "number" && Number.isSafeInteger(length) && length >= 0 &&
    (length > 0 || sizeBytes === 0) && length <= LINKED_FILE_CHUNK_BYTES && offset <= sizeBytes - length;
};

export const readLinkedRange = async (scope: LinkedFileScope, params: Record<string, unknown>): Promise<Buffer | null> => {
  if (!scope.ownerScope || !scope.deviceId || !isRange(params)) return null;
  const { linkedPath, sizeBytes, offset, length } = params;
  const { sourcePath, identity } = JSON.parse(await fs.readFile(grantFile(scope, linkedPath), "utf8"));
  if (typeof sourcePath !== "string" || linkedPathOf(scope.deviceId, sourcePath) !== linkedPath) return null;
  const handle = await openLinkedSource(sourcePath, scope.stellaDataDir);
  if (!handle) return null;
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.size !== BigInt(sizeBytes) || version(opened) !== identity) return null;
    const bytes = Buffer.alloc(length);
    let cursor = 0;
    while (cursor < length) {
      const { bytesRead } = await handle.read(bytes, cursor, length - cursor, offset + cursor);
      if (!bytesRead) return null;
      cursor += bytesRead;
    }
    return version(await handle.stat({ bigint: true })) === identity ? bytes : null;
  } finally {
    await handle.close();
  }
};