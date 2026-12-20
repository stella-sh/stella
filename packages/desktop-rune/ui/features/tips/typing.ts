// Words reaching a text field: typed, pasted, sent, or typed during a freeze and replayed (those carry no input time).
const TEXT_EVENTS: ReadonlySet<string> = new Set(["input", "paste", "submit"]);
// Anything else the person does with keys or the pointer.
const ACT_EVENTS: ReadonlySet<string> = new Set(["key", "press", "doublePress", "focus", "selection"]);

type EngineEvent = { e: string; input?: number | null };

/** Words went into a field: a dialog opening now would take the keyboard from under them. */
export const isTyping = (event: EngineEvent): boolean => TEXT_EVENTS.has(event.e);

/** The person typed, pressed or clicked: they are busy with something. */
export const isActivity = (event: EngineEvent): boolean => isTyping(event) || (Boolean(event.input) && ACT_EVENTS.has(event.e));

let lastAt = Number.NEGATIVE_INFINITY;
let watchers = 0;
let stop: (() => void) | undefined;

/** Keeps when the person last typed or pressed something while any tip is mounted; returns the stop. */
export function watchActivity(): () => void {
  watchers += 1;
  if (watchers === 1) {
    stop = globalThis.stella?.on?.("ev", (event) => {
      if (isActivity(event)) lastAt = performance.now();
    });
  }
  return () => {
    watchers -= 1;
    if (watchers > 0) return;
    stop?.();
    stop = undefined;
  };
}

/** Milliseconds since the person last typed or pressed something (Infinity before the first). */
export const sinceActivity = (): number => performance.now() - lastAt;