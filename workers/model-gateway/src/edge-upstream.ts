import { RpcTarget } from "cloudflare:workers";

/**
 * A provider request the owner gate sends from the receiving Worker instead of from itself: the
 * Worker runs in the Cloudflare data centre the caller connected to, while the gate stays where it
 * was first made, which can be a place a provider doesn't serve (every region refusal Dec 12-18 came
 * from gates in Hong Kong). Only for callers whose own country the host lists as served (managed-lane.ts).
 */
export type EdgeUpstreamInit = {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  /** A stream's byte length, so it goes out with a Content-Length as it would from the gate; null for a string. */
  length: number | null;
  body: ReadableStream<Uint8Array> | string | null;
};

export type EdgeUpstreamCall = {
  response(): Promise<Response>;
  cancel(): void;
};

export type EdgeFetch = (init: EdgeUpstreamInit) => Promise<EdgeUpstreamCall>;

/** One provider request sent from this Worker for the gate; the gate's Stop, hedge loss or give-up cancels it. */
export class EdgeUpstreamRequest extends RpcTarget implements EdgeUpstreamCall {
  readonly #abort = new AbortController();
  readonly #response: Promise<Response>;

  constructor(init: EdgeUpstreamInit, fetchFn: typeof fetch) {
    super();
    const body =
      init.body === null || typeof init.body === "string" || init.length === null
        ? init.body
        : init.body.pipeThrough(new FixedLengthStream(init.length));
    this.#response = fetchFn(init.url, {
      method: init.method,
      headers: init.headers,
      body,
      signal: this.#abort.signal,
    });
    // Read by the gate; one it gave up on is let go without a report.
    this.#response.catch(() => undefined);
  }

  response(): Promise<Response> {
    return this.#response;
  }

  cancel(): void {
    this.#abort.abort("canceled");
  }
}