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
  applyChanges(paths: string[], sourceDir?: string): Promise<RendererApplyOutcome>;
  /** Swaps the open window to the interface of the finished release unpacked at `slotDir`. */
  applyRelease(slotDir: string): Promise<RendererApplyOutcome>;
  quietFor(): Promise<number | null>;
  dispose(): void;
};

export type UiSwapTarget = KernelUiSwapBridge;

export function setUiSwapTarget(next: UiSwapTarget | null) {
  hostSwapHooks.uiBridge = next;
}

export const serveRendererSource = (options: { partition: string; log: (message: string) => void }): RendererSourceHandle => {
  serveMediaProtocol(options.partition, { readerOrigin: RENDERER_ORIGIN });
  serveCanvasProtocol(options.partition);
  return {
    async applyChanges(paths, sourceDir) {
      const target = hostSwapHooks.uiBridge;
      if (!target) return { mode: "reload", reason: "The interface host is not running." };
      return await target.apply(paths, sourceDir);
    },
    async applyRelease(slotDir) {
      const target = hostSwapHooks.uiBridge;
      if (!target?.applyRelease) return { mode: "reload", reason: "The interface host can't take another release in place." };
      return await target.applyRelease(slotDir);
    },
    async quietFor() {
      return (await hostSwapHooks.uiBridge?.quietFor()) ?? null;
    },
    dispose() {},
  };
};
