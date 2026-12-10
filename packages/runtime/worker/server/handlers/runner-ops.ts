import { METHOD_NAMES } from "@stella/contracts/protocol";
import { RunnerUnavailableError } from "../errors.js";
import { requireSession } from "../sessions.js";
import type { WorkerRpcHandlers } from "../rpc.js";
import { resumeComputerCleanup, terminatePiChatCommands } from "../pi-chats.js";

const runnerNow = (ctx: Parameters<WorkerRpcHandlers[string]>[1]) =>
  requireSession(ctx.sessions, () => new RunnerUnavailableError()).runner.current();

const DRIVE_PATHS_MAX = 2_000;

/** Drive paths from a request: strings only, at most a page's worth. */
const drivePaths = (params: unknown): string[] => {
  const paths = (params as { paths?: unknown } | null)?.paths;
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === "string" && path.length > 0).slice(0, DRIVE_PATHS_MAX) : [];
};

export const runnerOpsHandlers: WorkerRpcHandlers = {
  [METHOD_NAMES.INTERNAL_WORKER_KILL_ALL_SHELLS]: async (_params, ctx) => {
    const session = requireSession(
      ctx.sessions,
      () => new RunnerUnavailableError(),
    );
    await Promise.all([
      session.runnerCell.get()?.killAllShells(),
      terminatePiChatCommands(session),
    ]);
    return { ok: true };
  },

  [METHOD_NAMES.INTERNAL_WORKER_UPKEEP_RESUME]: async (_params, ctx) => {
    const session = requireSession(ctx.sessions, () => new RunnerUnavailableError());
    await resumeComputerCleanup(session, ctx.hostBus);
    return { ok: true };
  },

  [METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_AUTH_STATUS]: (_params, ctx) =>
    runnerNow(ctx).googleWorkspaceGetAuthStatus(),

  [METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_CONNECT]: (_params, ctx) =>
    runnerNow(ctx).googleWorkspaceConnect(),

  [METHOD_NAMES.INTERNAL_WORKER_GOOGLE_WORKSPACE_DISCONNECT]: (_params, ctx) =>
    runnerNow(ctx).googleWorkspaceDisconnect(),

  [METHOD_NAMES.INTERNAL_WORKER_DRIVE_KEEP_STATE]: (params, ctx) =>
    runnerNow(ctx).driveKeepState(drivePaths(params)),

  [METHOD_NAMES.INTERNAL_WORKER_DRIVE_ENSURE_LOCAL]: (params, ctx) =>
    runnerNow(ctx).driveEnsureLocal(drivePaths(params)),

  [METHOD_NAMES.INTERNAL_WORKER_DRIVE_SET_KEPT]: (params, ctx) =>
    runnerNow(ctx).driveSetKept(drivePaths(params), (params as { kept?: unknown } | null)?.kept === true),
};
