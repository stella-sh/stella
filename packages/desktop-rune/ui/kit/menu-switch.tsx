import { useCallback, useEffect, useRef, useState } from "react";
import { addMenuAnchor, addMenuTriggerPress, lastTriggerRects, menuTriggerPress, switchableTriggers } from "./menu-switch-registry";

/** Marks `id` as the element a menu, popover or panel drops from (call it whether or not it is open). */
export function useMenuAnchor(id: string | undefined) {
  useEffect(() => (id ? addMenuAnchor(id) : undefined), [id]);
}

/** Tells open menus what pressing the trigger `id` does, so pressing it while another menu is open switches in one press. */
export function useMenuTriggerPress(id: string | undefined, press: (() => void) | undefined) {
  const holder = useRef<{ current: () => void }>({ current: () => {} });
  holder.current.current = press ?? (() => {});
  const enabled = !!id && !!press;
  useEffect(() => (enabled && id ? addMenuTriggerPress(id, holder.current) : undefined), [id, enabled]);
  // A menu opens as the mouse goes down, as native menus do, not a click's hold later.
  useEffect(() => {
    if (!enabled || !id) return;
    globalThis.stella?.setPressOnDown?.(id, true);
    return () => globalThis.stella?.setPressOnDown?.(id, false);
  }, [id, enabled]);
}

type Rect = { id: string; x: number; y: number; w: number; h: number };

const ZERO_ABS = { left: 0, top: 0 } as const;

function inViewport(x: number, y: number, w: number, h: number): boolean {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (!(vw > 0 && vh > 0)) return true;
  return x + w > 0 && y + h > 0 && x < vw && y < vh;
}

function sameRects(a: readonly Rect[], b: readonly Rect[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i]!;
    const rb = b[i]!;
    if (
      ra.id !== rb.id ||
      Math.abs(ra.x - rb.x) >= 0.5 ||
      Math.abs(ra.y - rb.y) >= 0.5 ||
      Math.abs(ra.w - rb.w) >= 0.5 ||
      Math.abs(ra.h - rb.h) >= 0.5
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Rendered as a child of an open modal menu/popover: transparent press targets laid exactly over
 * every other menu trigger on screen. The modal makes the rest of the window inert and swallows an
 * outside press to dismiss itself; only its own subtree (and popovers anchored inside it) still
 * takes presses, so the targets are its children, placed by `absolute` offsets from its origin
 * (a zero-size marker reports where that is). A press on one closes this menu and presses that
 * trigger, so switching menus takes one press. Every other outside press, and Escape, still
 * dismisses as before.
 */
export function MenuSwitchTargets({ self, close }: { self: string | readonly string[]; close: () => void }) {
  const own = typeof self === "string" ? [self] : self;
  const key = own.join(" ");
  const closeRef = useRef(close);
  closeRef.current = close;
  const [rects, setRects] = useState<Rect[]>(() =>
    switchableTriggers(own).flatMap((id) => {
      const r = lastTriggerRects.get(id);
      return r && inViewport(r.x, r.y, r.w, r.h) ? [{ id, ...r }] : [];
    }),
  );
  const [origin, setOrigin] = useState<{ x: number; y: number } | null>(null);
  const handleOriginLayout = useCallback((r: { x: number; y: number }) => {
    setOrigin((o) => (o && Math.abs(o.x - r.x) < 0.5 && Math.abs(o.y - r.y) < 0.5 ? o : { x: r.x, y: r.y }));
  }, []);

  useEffect(() => {
    let live = true;
    const ids = switchableTriggers(key.split(" "));
    const control = globalThis.stella?.engine?.control;
    if (!ids.length || !control?.elements) return;
    // Query each registered trigger by key so Rune filters in-engine instead of serializing the whole window tree.
    const read = () => {
      void Promise.all(
        ids.map((id) =>
          control
            .elements(undefined, id)
            .then((els) => {
              const el = els.find((e) => e.key === id && !e.exiting && e.opacity > 0.01);
              if (!el) {
                lastTriggerRects.delete(id);
                return null;
              }
              const [x, y, w, h] = el.rect;
              if (!(w > 0 && h > 0) || !inViewport(x, y, w, h)) {
                lastTriggerRects.delete(id);
                return null;
              }
              lastTriggerRects.set(id, { x, y, w, h });
              return { id, x, y, w, h };
            })
            .catch(() => null),
        ),
      ).then((found) => {
        if (!live) return;
        const next = found.filter((r): r is Rect => r !== null);
        setRects((prev) => (sameRects(prev, next) ? prev : next));
      });
    };
    read();
    // Again once controls that spring as the menu opens (the rail widening under the pointer) settle.
    const again = setTimeout(() => {
      if (live) read();
    }, 450);
    return () => {
      live = false;
      clearTimeout(again);
    };
  }, [key]);

  return (
    <>
      <box
        absolute={ZERO_ABS}
        w={0}
        h={0}
        inert
        onLayout={handleOriginLayout}
      />
      {origin
        ? rects.map((r) => (
            <box
              key={r.id}
              id={`menu-switch-${own[0]}-${r.id}`}
              absolute={{ left: r.x - origin.x, top: r.y - origin.y }}
              w={r.w}
              h={r.h}
              noWindowDrag
              pressOnDown
              onPress={() => {
                const press = menuTriggerPress(r.id);
                closeRef.current();
                press?.current();
              }}
            />
          ))
        : null}
    </>
  );
}
