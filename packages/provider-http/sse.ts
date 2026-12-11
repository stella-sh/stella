export type ServerSentEvent = { event: string | null; data: string; raw: string[] };

const LF = 0x0a;
const CR = 0x0d;
const utf8 = new TextDecoder("utf-8");

/**
 * Splits a byte stream into lines on `\n`, `\r` or `\r\n` (an `\r` at the end of one
 * chunk and `\n` at the start of the next count once). Lines are decoded only once
 * complete, so a multi-byte character split across chunks decodes intact.
 */
export class LineDecoder {
  private buffer = new Uint8Array(256);
  private start = 0;
  private end = 0;
  private skipLeadingLF = false;

  decode(chunk: Uint8Array): string[] {
    let bytes = chunk;
    if (bytes.length === 0) return [];
    if (this.skipLeadingLF) {
      this.skipLeadingLF = false;
      if (bytes[0] === LF) bytes = bytes.subarray(1);
      if (bytes.length === 0) return [];
    }
    this.append(bytes);
    const lines: string[] = [];
    let index = this.start;
    while (index < this.end) {
      const byte = this.buffer[index];
      if (byte !== LF && byte !== CR) {
        index += 1;
        continue;
      }
      lines.push(utf8.decode(this.buffer.subarray(this.start, index)));
      this.start = index + 1;
      if (byte === CR) {
        if (this.start < this.end && this.buffer[this.start] === LF) this.start += 1;
        else if (this.start === this.end) this.skipLeadingLF = true;
      }
      index = this.start;
    }
    if (this.start === this.end) {
      this.start = 0;
      this.end = 0;
    }
    return lines;
  }

  flush(): string[] {
    this.skipLeadingLF = false;
    if (this.start === this.end) return [];
    return this.decode(new Uint8Array([LF]));
  }

  private append(bytes: Uint8Array): void {
    if (this.end + bytes.length > this.buffer.length) {
      const live = this.end - this.start;
      if (this.start >= this.buffer.length / 2 && live + bytes.length <= this.buffer.length) {
        this.buffer.copyWithin(0, this.start, this.end);
      } else {
        const grown = new Uint8Array(Math.max(this.buffer.length * 2, live + bytes.length, 256));
        grown.set(this.buffer.subarray(this.start, this.end));
        this.buffer = grown;
      }
      this.start = 0;
      this.end = live;
    }
    this.buffer.set(bytes, this.end);
    this.end += bytes.length;
  }
}

/** Assembles Server-Sent Events from lines per the WHATWG event-stream rules the SDKs follow. */
export class SSEDecoder {
  private event: string | null = null;
  private data: string[] = [];
  private chunks: string[] = [];

  decode(input: string): ServerSentEvent | null {
    const line = input.endsWith("\r") ? input.slice(0, -1) : input;
    if (!line) {
      if (!this.event && this.data.length === 0) return null;
      const sse = { event: this.event, data: this.data.join("\n"), raw: this.chunks };
      this.event = null;
      this.data = [];
      this.chunks = [];
      return sse;
    }
    this.chunks.push(line);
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
  let finished = false;
  try {
    if (signal.aborted) return;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (signal.aborted) return;
      for (const line of lines.decode(value)) {
        if (signal.aborted) return;
        const event = sse.decode(line);
        if (event) yield event;
      }
    }
    finished = true;
    if (signal.aborted) return;
    for (const line of lines.flush()) {
      if (signal.aborted) return;
      const event = sse.decode(line);
      if (event) yield event;
    }
    if (signal.aborted) return;
    const pending = sse.flush();
    if (pending) yield pending;
  } catch (error) {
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
