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
  applyChanges(paths: string[]): Promise<RendererApplyOutcome>;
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
    async applyChanges(paths) {
      const target = hostSwapHooks.uiBridge;
      if (!target) return { mode: "reload", reason: "The interface host is not running." };
      return await target.apply(paths);
    },
    async quietFor() {
      return (await hostSwapHooks.uiBridge?.quietFor()) ?? null;
    },
    dispose() {},
  };
};
