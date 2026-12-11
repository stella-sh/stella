import { createElement, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BoxProps } from "../rune";
import { useDocumentVisible } from "../shared/hooks/use-document-visible";
import { useWindowFocus } from "../shared/hooks/use-window-focus";
import { useLocale } from "../shared/i18n";
import { useReducedMotion } from "../shared/lib/interface-preferences";
import { useTokens } from "../theme/ThemeProvider";
import type { Tokens } from "../theme/tokens";
import { failLook } from "./store";
import type { LookDefinition, MaterialSlot, SurfaceAbout, SurfaceFrame, SurfaceSlot } from "./types";

/** The look this part of the interface is drawn in; null is Stella's own. */
export const useLook = (): LookDefinition | null => useTokens().look ?? null;

type SurfaceOwnProps = {
  slot: SurfaceSlot;
  /** The element this surface is drawn with. */
  as?: "col" | "row" | "box";
  /** Which of the slot's kinds this is. */
  variant?: string;
  /** What the surface holds, for a look that labels it. */
  about?: SurfaceAbout;
};

/**
 * One box of the standard interface that a look may redraw (`LookDefinition.surfaces`). Without a
 * look it is exactly the element named by `as` with these props. The element and its content keep
 * their place either way, so a change of look never remounts them.
 */
export function Surface({ slot, as = "box", variant, about, children, ...props }: SurfaceOwnProps & BoxProps) {
  const t = useTokens();
  let frame: SurfaceFrame | null | undefined;
  const restyle = t.look?.surfaces?.[slot];
  if (restyle) {
    try {
      frame = restyle(props, { t, variant, as, about });
    } catch (error) {
      // A look that fails on one surface comes off rather than taking the window down with it.
      console.error(`[looks] ${t.look!.id} failed on ${slot}:`, error);
      const id = t.look!.id;
      queueMicrotask(() => failLook(id));
    }
  }
  return createElement(as, frame?.props ? { ...props, ...frame.props } : props, frame?.under ?? null, frame?.content === undefined ? children : frame.content, frame?.over ?? null);
}

/** A standard material as the worn look restates it. Call inside the material's own `derive`, so it is worked out once per token set. */
export function lookMaterial<M>(t: Tokens, slot: MaterialSlot, base: M): M {
  const restate = t.look?.materials?.[slot];
  if (!restate) return base;
  try {
    return restate(t, base);
  } catch (error) {
    console.error(`[looks] ${t.look!.id} failed on the ${slot} material:`, error);
    const id = t.look!.id;
    queueMicrotask(() => failLook(id));
    return base;
  }
}

/**
 * Whether a look's scene should be moving at all: the window is showing and focused and the user
 * hasn't asked for reduced motion. A scene that is not live holds a still frame.
 */
export function useSceneLive(): boolean {
  const visible = useDocumentVisible();
  const focused = useWindowFocus();
  const reduced = useReducedMotion();
  return visible && focused && !reduced;
}

const IDLE_AFTER_MS = 15_000;
let idle = false;
const idleListeners = new Set<() => void>();
let idleTimer: ReturnType<typeof setTimeout> | undefined;

const IDLE_POLL_MS = 2000;
let watchingSince = 0;

const setIdle = (next: boolean) => {
  if (next === idle) return;
  idle = next;
  for (const listener of idleListeners) listener();
};

/**
 * Asks the engine how long the windows have gone without input, every 2 s. Each ask costs the engine
 * a whole-window frame, so it is never asked faster: a scene that must answer a press at once calls
 * `wakeScene()` from its press handler instead of waiting for the next ask. A window nobody has
 * touched since launch counts from when the scene began watching.
 */
function pollIdle() {
  clearTimeout(idleTimer);
  if (idleListeners.size === 0) return;
  const again = () => {
    idleTimer = setTimeout(pollIdle, IDLE_POLL_MS);
  };
  const since = (globalThis as { stella?: typeof stella }).stella?.engine?.sinceInput;
  if (!since) return;
  since().then((ms) => {
    setIdle((ms ?? performance.now() - watchingSince) >= IDLE_AFTER_MS);
    again();
  }, again);
}

/** Brings an idle scene back to its full rate now, without waiting for the next idle check: call it from a scene's own press handlers. */
export function wakeScene() {
  if (!idle) return;
  watchingSince = performance.now();
  setIdle(false);
  clearTimeout(idleTimer);
  idleTimer = setTimeout(pollIdle, IDLE_POLL_MS);
}

function watchIdle(listener: () => void) {
  idleListeners.add(listener);
  if (idleListeners.size === 1) {
    watchingSince = performance.now();
    pollIdle();
  }
  return () => {
    idleListeners.delete(listener);
    if (idleListeners.size === 0) {
      clearTimeout(idleTimer);
      idle = false;
    }
  };
}
const readIdle = () => idle;
const neverIdle = () => false;

/** Whether the user has left Stella alone for a while (about 15 s): a scene drops to its resting rate. */
export function useSceneIdle(): boolean {
  return useSyncExternalStore(watchIdle, readIdle, neverIdle);
}

/**
 * A scene's clock: calls `tick(now, dt)` at `fps` while the scene is live, at `idleFps` once the
 * user has been away (0 holds still), and not at all otherwise. Drive elements through their refs
 * (`ref.current.set({...})`) from it; never React state.
 */
export function useSceneTick(tick: (now: number, dt: number) => void, { fps = 30, idleFps = 8 }: { fps?: number; idleFps?: number } = {}) {
  const live = useSceneLive();
  const away = useSceneIdle();
  const latest = useRef(tick);
  latest.current = tick;
  const rate = !live ? 0 : away ? idleFps : fps;
  useEffect(() => {
    if (rate <= 0) return;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      latest.current(now, Math.min(0.25, (now - last) / 1000));
      last = now;
    }, 1000 / rate);
    return () => clearInterval(timer);
  }, [rate]);
}

/** A value that is recomputed every `ms` while the scene is live (the hour of the day, a slow drift). */
export function useSceneEvery<T>(ms: number, read: () => T): T {
  const live = useSceneLive();
  const [value, setValue] = useState(read);
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (!live) return;
    setValue(latest.current());
    const timer = setInterval(() => setValue(latest.current()), ms);
    return () => clearInterval(timer);
  }, [live, ms]);
  return value;
}

/**
 * A look's own words (a dock's headings, a name tag), kept beside the look: a table by locale with
 * English complete and the other 27 beside it. Returns the user's language, word by word over English.
 */
export function useLookText<T extends Record<string, string>>(table: { en: T } & Partial<Record<string, Partial<T>>>): T {
  const locale = useLocale();
  const own = table[locale];
  return own && locale !== "en" ? { ...table.en, ...own } : table.en;
}
