import * as Cause from "effect/Cause";
import * as Data from "effect/Data";

export class HostLockTimeoutError extends Data.TaggedError(
  "@stella/runtime/host/HostLockTimeoutError",
)<{
  readonly lockFile: string;
  readonly timeoutMs: number;
}> {
  override get message() {
    return `Timed out acquiring runtime host lock at ${this.lockFile} after ${this.timeoutMs}ms.`;
  }
}

export class WorkerProtocolMismatchError extends Data.TaggedError(
  "@stella/runtime/host/WorkerProtocolMismatchError",
)<{ readonly socketPath: string }> {
  override get message() {
    return `Runtime worker protocol mismatch while waiting for socket=${this.socketPath}.`;
  }
}

export class WorkerReadyTimeoutError extends Data.TaggedError(
  "@stella/runtime/host/WorkerReadyTimeoutError",
)<{ readonly socketPath: string }> {
  override get message() {
    return `Timed out waiting for runtime worker to become ready (socket=${this.socketPath}).`;
  }
}

/**
 * A worker this host spawned ended (or could not be launched) before it was
 * ready. `aotQuarantined` says it ran an AOT build now marked failed, so an
 * attach that resolves its entry again starts the worker without it.
 */
export class WorkerStartFailedError extends Data.TaggedError(
  "@stella/runtime/host/WorkerStartFailedError",
)<{
  readonly program: string;
  readonly ending: "failed" | "unavailable" | "stopped";
  readonly detail: string;
  readonly aotQuarantined: boolean;
}> {
  override get message() {
    const what =
      this.ending === "stopped"
        ? "was stopped before it was ready"
        : this.ending === "unavailable"
          ? "could not be launched"
          : "failed before it was ready";
    return `Stella's runtime worker at ${this.program} ${what} (${this.detail})${
      this.aotQuarantined ? "; its AOT build is not used again" : ""
    }.`;
  }
}

export class HostLockBusyError extends Data.TaggedError(
  "@stella/runtime/host/HostLockBusyError",
)<{ readonly lockFile: string }> {}

export class WorkerNotReadyError extends Data.TaggedError(
  "@stella/runtime/host/WorkerNotReadyError",
)<{ readonly socketPath: string }> {}

export const causeToThrowable = (cause: Cause.Cause<unknown>): unknown =>
  Cause.squash(cause);
