// The phone's stand-in for desktop-rune's gradient-file.ts, which renders the theme's backdrop to a
// PNG on disk from a Web Worker. The phone has no Workers (js/polyfills.ts), so the backdrop keeps its
// flat theme fill there, and nothing here touches the file system.
import type { GradientFrameInput } from "@stella/theme/gradient";

/** The 1.2.0 phone engine has no native gradient rasteriser (desktop's `__stellaNative.image.renderGradientAsync`). */
export const nativeGradient: ((...args: never[]) => Promise<{ path: string }>) | undefined = undefined;

export type GradientRequest = { id: number; input: GradientFrameInput; width: number; height: number; scale: number };
export type GradientReply = { id: number; path: string; width: number; height: number; error?: string };

export function rememberGradientPath(_input: GradientFrameInput, _width: number, _height: number, _scale: number, _path: string): void {}

export function getCachedGradientPath(_input: GradientFrameInput, _width: number, _height: number, _scale: number): string | null {
  return null;
}

export async function renderGradientFile({ id, width, height }: GradientRequest): Promise<GradientReply> {
  return { id, path: "", width, height, error: "Gradient files aren't rendered on the phone." };
}
