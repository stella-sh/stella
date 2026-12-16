export type ServerSentEvent = { event: string | null; data: string };

const LF = 0x0a;
const CR = 0x0d;
const utf8 = new TextDecoder("utf-8");
const EMPTY = new Uint8Array(0);

/**
 * Splits a byte stream into lines on `\n`, `\r` or `\r\n` (an `\r` at the end of one
 * chunk and `\n` at the start of the next count once). Lines are decoded only once
 * complete, so a multi-byte character split across chunks decodes intact.
 *
 * Between chunks it keeps only the unfinished line, copied out of its chunk, and joins
 * a line that spans many chunks once, when it ends: a stream with long events never
 * leaves a buffer the size of its largest event behind for the rest of the reply.
 */
export class LineDecoder {
  private tail: Uint8Array[] = [];
  private tailBytes = 0;
  private skipLeadingLF = false;

  decode(chunk: Uint8Array): string[] {
    let bytes = chunk;
    if (bytes.length === 0) return [];
    if (this.skipLeadingLF) {
      this.skipLeadingLF = false;
      if (bytes[0] === LF) bytes = bytes.subarray(1);
      if (bytes.length === 0) return [];
    }
    const lines: string[] = [];
    let start = 0;
    for (let index = 0; index < bytes.length; index += 1) {
      const byte = bytes[index];
      if (byte !== LF && byte !== CR) continue;
      lines.push(this.line(bytes.subarray(start, index)));
      start = index + 1;
      if (byte === CR) {
        if (start < bytes.length && bytes[start] === LF) {
          start += 1;
          index += 1;
        } else if (start === bytes.length) this.skipLeadingLF = true;
      }
    }
    if (start < bytes.length) {
      this.tail.push(bytes.slice(start));
      this.tailBytes += bytes.length - start;
    }
    return lines;
  }

  flush(): string[] {
    this.skipLeadingLF = false;
    if (this.tailBytes === 0) return [];
    return [this.line(EMPTY)];
  }

  private line(end: Uint8Array): string {
    if (this.tailBytes === 0) return utf8.decode(end);
    let whole: Uint8Array;
    if (this.tail.length === 1 && end.length === 0) whole = this.tail[0];
    else {
      whole = new Uint8Array(this.tailBytes + end.length);
      let at = 0;
      for (const piece of this.tail) {
        whole.set(piece, at);
        at += piece.length;
      }
      whole.set(end, at);
    }
    this.tail = [];
    this.tailBytes = 0;
    return utf8.decode(whole);
  }
}

/** Assembles Server-Sent Events from lines per the WHATWG event-stream rules the SDKs follow. */
export class SSEDecoder {
  private event: string | null = null;
  private data: string[] = [];

  decode(input: string): ServerSentEvent | null {
    const line = input.endsWith("\r") ? input.slice(0, -1) : input;
    if (!line) {
      if (!this.event && this.data.length === 0) return null;
      const sse = { event: this.event, data: this.data.length === 1 ? this.data[0] : this.data.join("\n") };
      this.event = null;
      this.data = [];
      return sse;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") this.event = value;
    else if (field === "data") this.data.push(value);
    return null;
  }

  flush(): ServerSentEvent | null {
    return this.decode("");
  }
}
const isAbortError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (("name" in error && (error as { name?: unknown }).name === "AbortError") ||
    ("message" in error && String((error as { message?: unknown }).message).includes("FetchRequestCanceledException")));

/**
 * Yields the events of an SSE response body. Ends quietly once `signal` aborts, the way
 * the OpenAI SDK's stream does; any other read failure is thrown. The body is cancelled
 * when iteration stops early.
 */
export async function* iterSSEMessages(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<ServerSentEvent, void, undefined> {
  const reader = body.getReader();
  const cancel = () => {
    reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const lines = new LineDecoder();
  const sse = new SSEDecoder();
  // The events of the chunk just read, oldest first. While the next read waits, nothing
  // else of a past chunk stays reachable: a paused reply holds only its unfinished line.
  const ready: ServerSentEvent[] = [];
  const take = (decoded: string[]) => {
    for (let index = 0; index < decoded.length; index += 1) {
      const event = sse.decode(decoded[index]);
      if (event) ready.push(event);
    }
  };
  let finished = false;
  try {
    if (signal.aborted) return;
    let read: Awaited<ReturnType<typeof reader.read>> | undefined;
    for (;;) {
      read = await reader.read();
      if (read.done) break;
      if (signal.aborted) return;
      take(lines.decode(read.value));
      read = undefined;
      while (ready.length > 0) {
        if (signal.aborted) return;
        yield ready.shift()!;
      }
    }
    finished = true;
    if (signal.aborted) return;
    take(lines.flush());
    const pending = sse.flush();
    if (pending) ready.push(pending);
    while (ready.length > 0) {
      if (signal.aborted) return;
      yield ready.shift()!;
    }  } catch (error) {
    if (!signal.aborted || (!isAbortError(error) && error !== signal.reason)) throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!finished) cancel();
    try {
      reader.releaseLock();
    } catch {
      // A pending read on a cancelled body still holds the lock on some runtimes.
    }
  }
}
