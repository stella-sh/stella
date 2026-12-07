// Bun's `new net.Socket({ fd })` closes at once instead of adopting the descriptor, and the native
// launchers hand Stella their channel as an inherited socket on fd 3 (launcher-client.ts), so that
// channel is a stream that reads and writes the descriptor directly.
//
// It is opened explicitly, never by replacing `net.Socket`: node:tls builds every TLSSocket with
// `NetSocket.call(this, …)` on whatever `net.Socket` is when it first loads, and a replacement
// called that way leaves the TLS socket uninitialized, so every node:https request crashed main.

import { writeSync } from "node:fs";
import { Duplex } from "node:stream";

class FdSocket extends Duplex {
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private pumping = false;

  constructor(private readonly fd: number) {
    super({ allowHalfOpen: false });
  }

  override _read() {
    if (this.pumping) return;
    this.pumping = true;
    this.reader ??= Bun.file(this.fd).stream().getReader();
    void this.pump();
  }

  private async pump() {
    try {
      while (true) {
        const { value, done } = await this.reader!.read();
        if (done) {
          this.push(null);
          return;
        }
        if (!this.push(Buffer.from(value))) break;
      }
    } catch (error) {
      this.destroy(error as Error);
    }
    this.pumping = false;
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    try {
      let offset = 0;
      while (offset < chunk.length) {
        try {
          offset += writeSync(this.fd, chunk, offset);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
          Bun.sleepSync(1);
        }
      }
      callback();
    } catch (error) {
      callback(error as Error);
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    void this.reader?.cancel().catch(() => {});
    callback(error);
  }

  ref() { return this; }
  unref() { return this; }
  setNoDelay() { return this; }
  setTimeout() { return this; }
}

/** A stream on an inherited descriptor (the launcher's fd-3 channel). */
export function openFdSocket(fd: number): FdSocket {
  return new FdSocket(fd);
}

export type { FdSocket };
