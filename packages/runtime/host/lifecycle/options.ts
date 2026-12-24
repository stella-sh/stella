import type { Socket } from "node:net";
import type { RuntimePaths } from "@stella/node-shared/worker/runtime-paths.js";
import type { RuntimeServerIdentity } from "../../worker/server-identity.js";

export type LifecycleConnection = {
  socket: Socket;
  pid: number;
  paths: RuntimePaths;
  spawned: boolean;
  identity?: RuntimeServerIdentity | null;
  /** A live worker was reused, but it runs other runtime sources than the checkout has now (its reported build stamp
   * differs): the client has it restart on the checkout's code before using it. */
  sourceChanged?: RuntimeSourceChange;
};

export type RuntimeSourceChange = { workerStamp: string; checkoutStamp: string };

export type LifecycleStartOptions = {
  stellaAppDir: string;
  freshOnly?: boolean;
  workerEntryPath: string;
  workerExecutable?: { path: string; stamp: string };
  /** The checkout's runtime source stamp when the caller already made it (`resolveRuntimeWorkerEntryAsync`). */
  sourceStamp?: string;
  bunBinaryPath?: string;
  idleShutdownMs?: number;
  env?: NodeJS.ProcessEnv;
  expectedProtocolVersion?: string;
  hostExecutablePath?: string;
  verifyIdentity?: { launchEnv: Record<string, string> };
  /** Runs when no runtime is alive and one is about to be started. */
  beforeSpawn?: () => Promise<void>;
};

export type LifecycleBudgets = {
  startPollIntervalMs: number;
  startTimeoutMs: number;
  socketConnectTimeoutMs: number;
  hostLockTimeoutMs: number;
  staleRetryTimeoutMs: number;
};

export const defaultLifecycleBudgets: LifecycleBudgets = {
  startPollIntervalMs: 50,
  startTimeoutMs: 30_000,
  socketConnectTimeoutMs: 1_000,
  hostLockTimeoutMs: 75_000,
  staleRetryTimeoutMs: 2_000,
};
