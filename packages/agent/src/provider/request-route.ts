/** What a host's transport is told about the model request it carries. */
export type StellaRequestRoute = {
  sessionId?: string;
  /** The whole body has left. The transport calls it at most once, and never after the response. */
  onRequestSent?: (bytes?: number) => void;
};

/** Set by Pi when the host bounds transcripts in memory: the request's own are let go once it is sent. */
export type HeldRequestOptions = {
  onRequestSent?: (body?: unknown, bytes?: number) => void;
  /** Reads the transcript back into the same `messages`, for a layer that asks the model again. */
  restoreTranscript?: () => Promise<void>;
};

export const restoreTranscript = async (options: object | undefined): Promise<void> => {
  await (options as HeldRequestOptions | undefined)?.restoreTranscript?.();
};

export const requestRoute = (
  options: { sessionId?: string } | undefined,
  body?: () => unknown,
): StellaRequestRoute => {
  const sent = (options as HeldRequestOptions | undefined)?.onRequestSent;
  return {
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    ...(sent ? { onRequestSent: (bytes?: number) => sent(body?.(), bytes) } : {}),
  };
};