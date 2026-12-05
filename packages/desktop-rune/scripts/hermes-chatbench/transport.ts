type Chatbench = { lastCommitAt?: number; send: ((frame: Uint8Array) => void) | null; fake?: (frame: Uint8Array) => void };

const COMMIT_OP = 9;
const cb = (globalThis as { __chatbench?: Chatbench }).__chatbench!;
let realFs: { writeSync(fd: number, buf: Uint8Array, off: number, len: number): number } | null = null;

export function writeSync(fd: number, buf: Uint8Array, off = 0, len = buf.length - off): number {
  const frame = off === 0 && len === buf.length ? buf : buf.subarray(off, off + len);
  if (len >= 22 && frame[len - 18] === COMMIT_OP) cb.lastCommitAt = performance.now();
  if (cb.send) {
    cb.send(frame);
    return len;
  }
  if (cb.fake) {
    cb.fake(frame);
    return len;
  }
  realFs ??= (process as unknown as { getBuiltinModule(name: string): typeof realFs }).getBuiltinModule("node:fs");
  return realFs!.writeSync(fd, buf, off, len);
}
