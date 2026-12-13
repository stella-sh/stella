import { constants, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import type { ReleaseDelta } from "@stella/contracts/app-release";
import { DownloadError, downloadVerified, sha256OfFile, type SyncLog } from "./source-hygiene.js";

// scripts/lib/release-delta.mjs. The downloaded patch AND the reconstructed
// tar are bound by the same hybrid signature as the full platform archive.
// No tar parser sees a byte until the output on disk has verified. The old
// slot is a read-only, untrusted dictionary, never the destination of a write.
const BLOCK = 4 << 20;
const read = async (file: FileHandle, bytes: Buffer, position: number) => {
  for (let at = 0; at < bytes.length;) {
    const { bytesRead } = await file.read(bytes, at, bytes.length - at, position + at);
    if (!bytesRead) throw new Error("Short delta or base file");
    at += bytesRead;
  }
};

const addFile = async (root: string, name: string, spans: number[], frame: Buffer, scratch: Buffer) => {
  if (/[\\:\0]/.test(name) || name.split("/").some((p) => !p || p === "." || p === "..")) throw new Error("Invalid delta member");
  const source = path.resolve(root, name);
  const resolved = await fs.realpath(source);
  if (!resolved.startsWith(root + path.sep) || !(await fs.lstat(source)).isFile()) throw new Error("Invalid delta base");
  const file = await fs.open(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const size = (await file.stat()).size;
    let start = -1,
      end = -1;
    // Native code often moves thousands of tiny spans. Visit them in source
    // order and prefetch nearby bytes, not a whole block per relocation.
    const order = Array.from({ length: spans.length / 3 }, (_, i) => i * 3);
    order.sort((a, b) => spans[a + 1]! - spans[b + 1]!);
    for (const i of order) {
      let out = spans[i]!,
        from = spans[i + 1]!,
        left = spans[i + 2]!;
      if (!(out >= 0 && from >= 0 && left > 0 && from + left <= size && out + left <= frame.length)) throw new Error("Invalid delta extent");
      while (left > 0) {
        if (from < start || from >= end) {
          start = from;
          end = Math.min(start + Math.max(16384, left), size);
          await read(file, scratch.subarray(0, end - start), start);
        }
        const n = Math.min(left, end - from);
        for (let j = 0; j < n; j++) frame[out + j] = frame[out + j]! + scratch[from - start + j]!;
        left -= n;
        from += n;
        out += n;
      }
    }
  } finally {
    await file.close();
  }
};

const reconstruct = async (base: string, input: string, output: string, delta: ReleaseDelta, signal?: AbortSignal) => {
  const root = await fs.realpath(base);
  const patch = await fs.open(input, "r");
  try {
    const tar = await fs.open(output, "wx");
    try {
      const scratch = Buffer.allocUnsafe(BLOCK);
      let written = 0;
      for (let pos = 0; pos < delta.bytes;) {
        signal?.throwIfAborted();
        await read(patch, scratch.subarray(0, 4), pos);
        const size = scratch.readUInt32LE(0);
        pos += 4;
        if (!size || size > 4 * BLOCK || pos + size > delta.bytes) throw new Error("Invalid delta frame");
        const bytes = Buffer.allocUnsafe(size);
        await read(patch, bytes, pos);
        pos += size;
        const data = await Bun.zstdDecompress(bytes);
        const header = 4 + data.readUInt32LE(0);
        const frame = data.subarray(header);
        if (!frame.length || frame.length > BLOCK || written + frame.length > delta.tarBytes) throw new Error("Invalid delta output size");
        const rows = JSON.parse(data.toString("utf8", 4, header)) as [string, number[]][];
        for (const [name, spans] of rows) {
          signal?.throwIfAborted();
          await addFile(root, name, spans, frame, scratch);
        }
        await tar.writeFile(frame);
        written += frame.length;
      }
      if (written !== delta.tarBytes) throw new Error("Incomplete delta output");
    } finally {
      await tar.close();
    }
  } finally {
    await patch.close();
  }
  if ((await sha256OfFile(output)) !== delta.tarSha256) throw new Error("Reconstructed tar differs from signed release");
};

export type DeltaStep = { url: string; delta: ReleaseDelta };
export type DeltaPlan = { base: string; steps: DeltaStep[] };

/** Only the final tar is extracted into staging. Skipped releases live in
 * private scratch, never in slots.json, the ratchet or the engine cache. */
export async function tryDeltas(args: {
  kind: "app" | "engine";
  plan?: DeltaPlan;
  work: string;
  staging: string;
  unpack: (tar: string, into: string) => Promise<void>;
  allowLocal?: boolean;
  signal?: AbortSignal;
  log?: SyncLog;
}) {
  const { kind, plan, staging, unpack, allowLocal, signal, log } = args;
  if (!plan?.steps.length) return false;
  let base = plan.base;
  const work = await fs.mkdtemp(`${args.work}-`);
  const patch = path.join(work, "patch");
  const tar = path.join(work, "result.tar");
  try {
    if (!(await fs.lstat(base)).isDirectory()) throw new Error("Missing delta base");
    let bytes = 0;
    for (const [i, { url, delta }] of plan.steps.entries()) {
      await downloadVerified({ url, file: patch, sha256: delta.sha256, bytes: delta.bytes, attempts: 2, allowLocal, signal, log });
      await reconstruct(base, patch, tar, delta, signal);
      await fs.rm(patch);
      if (i > 0) await fs.rm(base, { recursive: true, force: true });
      base = i === plan.steps.length - 1 ? staging : path.join(work, String(i));
      await fs.mkdir(base);
      await unpack(tar, base);
      await fs.rm(tar);
      bytes += delta.bytes;
    }
    log?.("app-source.delta-applied", { kind, steps: plan.steps.length, bytes });
    return true;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DownloadError && error.why === "disk") throw error;
    log?.("app-source.delta-fallback", { kind, reason: error instanceof Error ? error.message : String(error) });
    await fs.rm(staging, { recursive: true, force: true });
    return false;
  } finally {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}
