import { command, request, bridgeDialogOpen } from "../kernel/bridge-io";
import { hostDialogs, hostSwapHooks } from "../kernel/platform-vault";
import { prepareModalRestore } from "../reconciler";
import { drawnMenus } from "./drawn-menus";
import { pauseAllForHostSwap } from "./swap-pauses";

const STATE = Symbol.for("stella.rune.retainedHost");
type State = { ticket: number | null; retiring: boolean; resume?: (() => void) | null };
const state = ((globalThis as Record<symbol, State>)[STATE] ??= { ticket: null, retiring: false });

export const retainingHost = () => state.retiring;

export const canRetainHost = () =>
  (process.env.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/).includes("retained-host-v1") &&
  Boolean(process.env.STELLA_RUNE_BRIDGE_IN_FD && process.env.STELLA_RUNE_BRIDGE_OUT_FD) &&
  (process.env.STELLA_LAUNCHER !== "1" || Boolean((process.platform === "win32" ? process.env.STELLA_LAUNCHER_PIPE : process.env.STELLA_LAUNCHER_SOCKET)?.trim()));

/** Admission only: never pause the old host or stage its successor here. */
export const checkRetainedHostWindow = async () => {
  if (!canRetainHost() || state.retiring) throw new Error("The engine cannot replace the host");
  const check = await hostSwapHooks.checkCanTeardown?.();
  if (!check?.ok) throw new Error(`Host replacement busy: ${check?.reason ?? "host not ready"}`);
  if (hostDialogs.pending.size || bridgeDialogOpen() || drawnMenus.pending().length || !prepareModalRestore()) throw new Error("Host replacement busy: a dialog or menu is open");
};

export async function stageRetainedHost(appDir: string): Promise<void> {
  await checkRetainedHostWindow();
  if (state.ticket !== null) throw new Error("A host is already staged");
  const resume = await pauseAllForHostSwap();
  state.resume = resume;
  try {
    state.ticket = await request<number>("host.stage", { appDir });
  } catch (error) {
    resumePaused();
    throw error;
  }
}

const resumePaused = () => {
  const resume = state.resume;
  state.resume = null;
  resume?.();
};

export function cancelRetainedHost(): void {
  if (state.ticket === null || state.retiring) return;
  command({ cmd: "host.cancel", ticket: state.ticket });
  state.ticket = null;
  resumePaused();
}

/** After this fence, the old host must run relaunch cleanup and exit 75. Only its successor can draw again. */
export async function commitRetainedHost(): Promise<void> {
  await checkRetainedHostWindow();
  if (state.ticket === null) throw new Error("No host staged");
  await request("host.commit", { ticket: state.ticket });
  state.retiring = true;
  state.ticket = null;
}