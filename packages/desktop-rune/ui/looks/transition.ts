import { getResolvedReduceMotion } from "../shared/lib/interface-preferences";

/**
 * A change of look, shown as the engine's swap transition (`engine/src/swapfx.rs`): the window as
 * it was pulls out of focus while the new look comes into focus through it, each shape in its own
 * outline. It is the transition a hot swap gets, asked for from the interface: `swapfx.begin`
 * keeps the frame on screen, `commitAsSwap` commits the change as the one it waits for.
 */

/** The focus pull from begin to rest: out 0.18 s, the in spring 0.34 s after a 0.09 s delay, and its tail. */
const RUN_MS = 620;
/** How long to wait to hear that the engine took the new frame before carrying on regardless. */
const TAKEN_MAX_MS = 700;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Starts the transition's pipelines compiling, so the first change of look doesn't wait for them. */
export function warmLookTransition() {
  if (getResolvedReduceMotion()) return;
  (globalThis as { stella?: typeof stella }).stella?.command({ cmd: "swapfx.warm" });
}

/** Makes `change` (which sets what is worn) and resolves once the window has settled into it. */
export async function changeLook(change: () => void): Promise<void> {
  const host = (globalThis as { stella?: typeof stella }).stella;
  const visible = typeof document === "undefined" || document.visibilityState !== "hidden";
  if (!host?.commitAsSwap || !visible || getResolvedReduceMotion()) {
    change();
    return;
  }
  let taken: () => void = () => {};
  const heard = new Promise<void>((resolve) => (taken = resolve));
  const stop = host.on("swapfx", () => taken());
  const began = performance.now();
  try {
    host.command({ cmd: "swapfx.begin" });
    host.commitAsSwap(change);
  } catch (error) {
    host.command({ cmd: "swapfx.cancel" });
    stop();
    throw error;
  }
  await Promise.race([heard, sleep(TAKEN_MAX_MS)]);
  stop();
  await sleep(Math.max(0, RUN_MS - (performance.now() - began)));
}
