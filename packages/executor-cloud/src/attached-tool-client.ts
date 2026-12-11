import * as Effect from "effect/Effect";
import {
  attachedToolClientFailure,
  attachedToolClientPaths,
  runAttachedToolClientAsync,
  type AttachedToolClientPaths,
} from "./attached-tool-client-core.js";

export {
  attachedToolClientFailure,
  attachedToolClientPaths,
  runAttachedToolClientAsync,
  type AttachedToolClientPaths,
};

const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

export const runAttachedToolClient = (
  paths: AttachedToolClientPaths,
): Effect.Effect<void, Error> =>
  Effect.tryPromise({
    try: () => runAttachedToolClientAsync(paths),
    catch: asError,
  });
