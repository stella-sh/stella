import type { RendererApplyOutcome } from "../../source/renderer-protocol.js";

export type RuntimeActivation =
  | { status: "active"; stamp: string; pid: number }
  | { status: "busy" }
  | { status: "failed"; detail: string };

/** What the running runtime said when asked to load its extensions again (`applyRuntimeChanges`). */
export type ExtensionsReload =
  | { mode: "swap"; extensionsPath?: string; asleep?: boolean; reloaded?: number; ms?: number }
  | { mode: "declined" | "restart"; reason?: string; loadFailed?: boolean };

export type LiveActivation = {
  canActivateRuntime: () => Promise<boolean>;
  /** Has the running runtime load its extensions again from where it reads them, in place; it never restarts for this. */
  reloadExtensions?: (paths: string[]) => Promise<ExtensionsReload>;
  activeRuntimeDir: () => string | undefined;
  activateRuntime: (
    targetDir: string,
    rollback: () => Promise<void>,
    commit: () => Promise<void>,
    sourceDir: string,
  ) => Promise<RuntimeActivation>;
};

export class ActivationFailed extends Error {
  constructor(readonly stage: "busy" | "runtime" | "renderer", message: string) {
    super(message);
  }
}

export const requireIdleRuntime = async (live: LiveActivation) => {
  if (!(await live.canActivateRuntime().catch(() => false))) {
    throw new ActivationFailed("busy", "Stella is still working. The change can go in when the runtime is free.");
  }
};

export async function activateLive(options: {
  live: LiveActivation;
  sourceDir: string;
  runtimeDir?: string;
  checkRuntimeQuiet?: () => Promise<void>;
  render?: () => Promise<RendererApplyOutcome> | undefined;
  commit: () => Promise<void>;
  rollback: (rendered: boolean, cause: unknown) => Promise<void>;
}) {
  let renderer: RendererApplyOutcome["mode"] = "none";
  let rolledBack: Promise<void> | undefined;
  let rejected: unknown;
  const rollback = () => (rolledBack ??= options.rollback(renderer !== "none", rejected ?? new Error("The new runtime could not take over.")));
  const commit = async () => {
    try {
      if (options.render) {
        const result = await options.render();
        if (result?.mode === "failed") throw new ActivationFailed("renderer", result.error);
        if (!result || result.mode === "reload" || result.mode === "none") {
          throw new ActivationFailed("renderer", result?.mode === "reload" && result.reason || "The window couldn't take the new interface.");
        }
        renderer = result.mode;
      }
      await options.commit();
    } catch (error) {
      rejected = error;
      throw error;
    }
  };
  try {
    if (options.runtimeDir) {
      // Preparing and signing the checkout can outlast the quiet moment that admitted it.
      await options.checkRuntimeQuiet?.();
      const result = await options.live.activateRuntime(options.runtimeDir, rollback, commit, options.sourceDir);
      if (rejected) throw rejected;
      if (result.status === "busy") throw new ActivationFailed("busy", "The runtime became busy while the change was being prepared.");
      if (result.status === "failed") throw new ActivationFailed("runtime", result.detail);
      return { renderer, runtimePid: result.pid, stamp: result.stamp };
    }
    await commit();
    return { renderer };
  } catch (error) {
    rejected ??= error;
    await rollback();
    throw error;
  }
}