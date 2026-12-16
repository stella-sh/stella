/**
 * What a host that is about to be replaced lets go of, and its successor takes up again by itself at start: listening
 * for "Hey Stella" and keeping the computer awake. They are settings left on, not work in progress, so they never hold
 * an update back. The engine counts them as busy while they run, so they pause first.
 */
type Pause = () => (() => void) | Promise<() => void>;

const KEY = Symbol.for("stella.rune.swapPauses");
const pauses = ((globalThis as Record<symbol, unknown>)[KEY] ??= new Map<string, Pause>()) as Map<string, Pause>;

/** One per name: a host generation reloaded in place replaces the one before it. */
export const pauseForHostSwap = (name: string, pause: Pause): (() => void) => {
  pauses.set(name, pause);
  return () => {
    if (pauses.get(name) === pause) pauses.delete(name);
  };
};

/** Pauses them all; the result resumes them, for a swap that did not happen. */
export const pauseAllForHostSwap = async (): Promise<() => void> => {
  const resumes: Array<() => void> = [];
  for (const pause of pauses.values()) {
    try {
      resumes.push(await pause());
    } catch (error) {
      console.error("[host-swap] could not pause:", error);
    }
  }
  return () => {
    for (const resume of resumes.splice(0)) {
      try {
        resume();
      } catch (error) {
        console.error("[host-swap] could not resume:", error);
      }
    }
  };
};