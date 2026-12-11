import { useEffect, useState } from "react";
import { parsePreview, type PreviewRequest, type PreviewResult } from "@/shell/display/preview-parser";

export const PREVIEW_UNAVAILABLE = "shell.display.preview.unavailable";
export const PREVIEW_WORKER_IDLE_MS = 30_000;

type PreviewResponse = { result?: PreviewResult; error?: string };

/**
 * WeakMap cache keyed by the immutable `Uint8Array` buffer returned from `useDisplayFileBytes`.
 * Automatically collected when the file-data cache evicts the buffer, so reopening or detaching
 * a viewer skips re-parsing while closed files retain zero parsed preview memory.
 */
const parsedByBytes = new WeakMap<Uint8Array, Map<string, PreviewResponse>>();

const bytesRequestKey = (request: PreviewRequest): { bytes: Uint8Array; key: string } | null => {
  if (request.kind === "table") {
    return { bytes: request.bytes, key: `table:${request.delimiter}:${request.truncated ? 1 : 0}` };
  }
  if (request.kind === "markdown") {
    return { bytes: request.bytes, key: `markdown:${request.truncated ? 1 : 0}` };
  }
  if (request.bytes && request.patch === undefined) {
    return { bytes: request.bytes, key: `diff:${request.filePath}:${request.truncated ? 1 : 0}` };
  }
  return null;
};

const peekCached = (request: PreviewRequest | null): PreviewResponse | null => {
  if (!request) return null;
  const info = bytesRequestKey(request);
  if (!info) return null;
  return parsedByBytes.get(info.bytes)?.get(info.key) ?? null;
};

const storeCached = (request: PreviewRequest, response: PreviewResponse): void => {
  const info = bytesRequestKey(request);
  if (!info || response.error) return;
  let bucket = parsedByBytes.get(info.bytes);
  if (!bucket) {
    bucket = new Map();
    parsedByBytes.set(info.bytes, bucket);
  }
  bucket.set(info.key, response);
};

/** desktop-ui's preview parse, off the commit that asked for it (inputs are capped by the callers). */
export function usePreviewParser(request: PreviewRequest | null) {
  const cached = peekCached(request);
  const [state, setState] = useState<{ request: PreviewRequest; response: PreviewResponse } | null>(null);
  useEffect(() => {
    if (!request || cached) return;
    let live = true;
    const timer = setTimeout(() => {
      let response: PreviewResponse;
      try {
        response = { result: parsePreview(request) };
        storeCached(request, response);
      } catch (error) {
        response = { error: error instanceof Error ? error.message : String(error) };
      }
      if (live) setState({ request, response });
    }, 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [request, cached]);
  if (cached) return cached;
  return request && state?.request === request ? state.response : null;
}
