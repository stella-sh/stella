// Clients can keep an HTTP request open while idle. Never let a direct PUT
// stream outlive the Gate's cleanup lease, even if prepare's reply was delayed.
// The 5-minute gap before cleanup is for the final R2 acknowledgement.
export const DIRECT_STREAM_MS = 10 * 60_000;

export const directUploadBody = (
  source: ReadableStream<Uint8Array> | null,
  bytes: number,
  writeUntil: number | undefined,
): ReadableStream<Uint8Array> | Uint8Array => {
  // A retiring Gate may not include a deadline during the reader rollout.
  const remaining = writeUntil === undefined ? DIRECT_STREAM_MS : Math.min(DIRECT_STREAM_MS, writeUntil - Date.now());
  if (!(remaining > 0)) throw new Error("Direct upload deadline passed.");
  if (!bytes) return new Uint8Array(0);
  if (!source) throw new Error("The upload has no body.");
  return source.pipeThrough(new FixedLengthStream(bytes), { signal: AbortSignal.timeout(remaining) });
};