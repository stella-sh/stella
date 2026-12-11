// Events the desktop services send to a window's UI. Each event is a typed object: a service sends
// it to a WebContents (or broadcasts it to windows), and the UI of that window subscribes to it
// through its desktop API's `on…` methods. Payloads are structured clones, delivered on a
// microtask in order, so a listener never shares objects with the services.

import { clone } from "./clone";

type Listener = (...payload: unknown[]) => void;

/** The arguments of an event's listener: none for a signal (`UiEvent<void>`), else its payload. */
export type PayloadArgs<P> = [P] extends [void] ? [] : [payload: P];

type EventTarget = { isDestroyed(): boolean; readonly uiEvents: UiEventListeners };
type WindowLike = { isDestroyed(): boolean; readonly webContents: EventTarget };

export class UiEvent<P = void> {
  declare private readonly payload: (payload: P) => void;
  readonly name?: string;

  constructor(name?: string) {
    this.name = name;
  }

  send(contents: EventTarget, ...payload: PayloadArgs<P>): void {
    if (contents.isDestroyed()) return;
    contents.uiEvents.deliver(this, payload);
  }

  broadcast(windows: Iterable<WindowLike>, ...payload: PayloadArgs<P>): void {
    for (const window of windows) {
      if (!window.isDestroyed()) this.send(window.webContents, ...payload);
    }
  }
}

const internedEvents = new Map<string, UiEvent<any>>();

/**
 * Creates (or returns the Kernel-interned) typed UI event. Passing a stable `name` preserves object
 * identity across hot-swapped host/main generations so already-mounted UI listeners keep receiving
 * events without resubscribing.
 */
export const uiEvent = <P = void>(name?: string): UiEvent<P> => {
  if (!name) return new UiEvent<P>();
  let existing = internedEvents.get(name);
  if (!existing) {
    existing = new UiEvent<P>(name);
    internedEvents.set(name, existing);
  }
  return existing as UiEvent<P>;
};

/** One WebContents' UI listeners, by event. */
export class UiEventListeners {
  private readonly listeners = new Map<UiEvent<any>, Set<Listener>>();

  on<P>(event: UiEvent<P>, listener: (...payload: PayloadArgs<P>) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener as Listener);
    return () => this.listeners.get(event)?.delete(listener as Listener);
  }

  clear() {
    this.listeners.clear();
  }

  deliver(event: UiEvent<any>, args: unknown[]) {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    const argc = args.length;
    let run: () => void;
    if (argc === 0) {
      run = () => {
        if (set.size === 0) return;
        if (set.size === 1) {
          const listener = set.values().next().value!;
          try { listener(); } catch (error) { console.error("[ui-events] a UI listener failed:", error); }
          return;
        }
        for (const listener of [...set]) {
          try { listener(); } catch (error) { console.error("[ui-events] a UI listener failed:", error); }
        }
      };
    } else if (argc === 1) {
      const p0 = clone(args[0]);
      run = () => {
        if (set.size === 0) return;
        if (set.size === 1) {
          const listener = set.values().next().value!;
          try { listener(p0); } catch (error) { console.error("[ui-events] a UI listener failed:", error); }
          return;
        }
        for (const listener of [...set]) {
          try { listener(p0); } catch (error) { console.error("[ui-events] a UI listener failed:", error); }
        }
      };
    } else {
      const payload = args.map(clone);
      run = () => {
        if (set.size === 0) return;
        for (const listener of [...set]) {
          try {
            listener(...payload);
          } catch (error) {
            console.error("[ui-events] a UI listener failed:", error);
          }
        }
      };
    }
    if (held) held.push(run);
    else queueMicrotask(run);
  }
}

let held: Array<() => void> | null = null;

/** Holds service → UI deliveries (streaming replies, notifications) while a hot swap's
 *  before and after are taken, so the swap compares the same app state on both sides. */
export function holdDeliveries() {
  held ??= [];
}

/** Delivers what was held, in order. */
export function releaseDeliveries() {
  const queued = held;
  held = null;
  for (const run of queued ?? []) queueMicrotask(run);
}
