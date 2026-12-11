import { RAW_SHELL_OUTPUT_MAX_BYTES } from "../head-tail-output-buffer.js";

export type ShellChannel = "stdout" | "stderr";

type Span = { channel: ShellChannel; bytes: Buffer };

const omissionMarker = (omittedBytes: number) => `\n... ${omittedBytes} bytes omitted ...\n`;

/**
 * A command's stdout and stderr kept apart under one byte budget shared by both (never one each), with
 * the same head/tail policy as the merged transcript: the first half of the budget keeps the earliest
 * bytes, the rest the latest, and each channel marks where its own bytes were dropped. Callers keep
 * feeding it after the cap so both pipes keep draining.
 */
export class ShellChannelCapture {
  readonly #headBudget: number;
  readonly #tailBudget: number;
  readonly #head: Span[] = [];
  #headBytes = 0;
  #tail: Span[] = [];
  #tailStart = 0;
  #tailBytes = 0;
  readonly #omitted: Record<ShellChannel, number> = { stdout: 0, stderr: 0 };

  constructor(maxBytes = RAW_SHELL_OUTPUT_MAX_BYTES) {
    const budget = Math.max(0, Math.floor(maxBytes));
    this.#headBudget = Math.floor(budget / 2);
    this.#tailBudget = budget - this.#headBudget;
  }

  push(channel: ShellChannel, text: string): void {
    if (!text) return;
    let bytes = Buffer.from(text, "utf8");
    const headRoom = this.#headBudget - this.#headBytes;
    if (headRoom > 0) {
      const kept = bytes.length <= headRoom ? bytes : bytes.subarray(0, headRoom);
      this.#head.push({ channel, bytes: kept });
      this.#headBytes += kept.length;
      if (kept.length === bytes.length) return;
      bytes = bytes.subarray(kept.length);
    }
    if (this.#tailBudget === 0) {
      this.#omitted[channel] += bytes.length;
      return;
    }
    if (bytes.length > this.#tailBudget) {
      this.#omitted[channel] += bytes.length - this.#tailBudget;
      bytes = bytes.subarray(bytes.length - this.#tailBudget);
    }
    this.#tail.push({ channel, bytes });
    this.#tailBytes += bytes.length;
    while (this.#tailBytes > this.#tailBudget) {
      const first = this.#tail[this.#tailStart]!;
      const excess = this.#tailBytes - this.#tailBudget;
      if (first.bytes.length <= excess) {
        this.#omitted[first.channel] += first.bytes.length;
        this.#tailBytes -= first.bytes.length;
        this.#tailStart += 1;
      } else {
        this.#omitted[first.channel] += excess;
        first.bytes = first.bytes.subarray(excess);
        this.#tailBytes -= excess;
      }
    }
    if (this.#tailStart > 64 && this.#tailStart * 2 > this.#tail.length) {
      this.#tail = this.#tail.slice(this.#tailStart);
      this.#tailStart = 0;
    }
  }

  text(channel: ShellChannel): string {
    const parts: Buffer[] = [];
    for (const span of this.#head) if (span.channel === channel) parts.push(span.bytes);
    const omitted = this.#omitted[channel];
    if (omitted > 0) parts.push(Buffer.from(omissionMarker(omitted), "utf8"));
    for (let index = this.#tailStart; index < this.#tail.length; index += 1) {
      const span = this.#tail[index]!;
      if (span.channel === channel) parts.push(span.bytes);
    }
    return parts.length === 1 ? parts[0]!.toString("utf8") : Buffer.concat(parts).toString("utf8");
  }
}