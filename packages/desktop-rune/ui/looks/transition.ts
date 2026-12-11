import { getResolvedReduceMotion } from "../shared/lib/interface-preferences";

const RUN_MS = 620;
const TAKEN_MAX_MS = 700;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function warmLookTransition() {
  if (getResolvedReduceMotion()) return;
  (globalThis as { stella?: typeof stella }).stella?.command({ cmd: "swapfx.warm" });
}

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
