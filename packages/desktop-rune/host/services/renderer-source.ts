// `serveRendererSource`: the UI is the host's hot-swapped `ui/`, so only the protocols WebViews
// read from (stella-media, canvas) are served, and interface changes go to the host's UI swap.

import { serveCanvasProtocol } from "../../main/source/canvas-protocol";
import { serveMediaProtocol } from "../../main/source/media-protocol";
import { RENDERER_ORIGIN } from "@stella/node-shared/renderer/origin";
import { hostSwapHooks, type KernelUiSwapBridge } from "../kernel/platform-vault";

export type RendererApplyOutcome =
  | { mode: "none" | "hot" }
  | { mode: "swap"; swaps: number }
  | { mode: "reload"; reason?: string }
  | { mode: "failed"; error: string; reloaded: boolean };

type RendererSourceHandle = {
  applyChanges(paths: string[], options?: { reload?: boolean; freshBuilder?: boolean }): Promise<RendererApplyOutcome>;
  quietFor(): Promise<number | null>;
  freshBuilder(): void;
  dispose(): void;
};

export type UiSwapTarget = KernelUiSwapBridge;

/** The host's UI loader registers here (on Kernel hostSwapHooks) so every host+main generation reaches it. */
export function setUiSwapTarget(next: UiSwapTarget | null) {
  hostSwapHooks.uiBridge = next;
}

export const serveRendererSource = (options: { partition: string; log: (message: string) => void }): RendererSourceHandle => {
  serveMediaProtocol(options.partition, { readerOrigin: RENDERER_ORIGIN });
  serveCanvasProtocol(options.partition);
  return {
    async applyChanges(paths, applyOptions) {
      const target = hostSwapHooks.uiBridge;
      if (!target) return { mode: "reload", reason: "The interface host is not running." };
      return await target.apply(paths, applyOptions);
    },
    async quietFor() {
      return (await hostSwapHooks.uiBridge?.quietFor()) ?? null;
    },
    freshBuilder() {
      hostSwapHooks.uiBridge?.freshBuilder();
    },
    dispose() {},
  };
};
