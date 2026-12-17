import { useCallback, useEffect, useRef, useState } from "react";
import { addMenuAnchor, addMenuTriggerPress, lastTriggerRects, menuTriggerPress, switchableTriggers } from "./menu-switch-registry";

export function useMenuAnchor(id: string | undefined) {
  useEffect(() => (id ? addMenuAnchor(id) : undefined), [id]);
}

export function useMenuTriggerPress(id: string | undefined, press: (() => void) | undefined) {
  const holder = useRef<{ current: () => void }>({ current: () => {} });
  holder.current.current = press ?? (() => {});
  const enabled = !!id && !!press;
  useEffect(() => (enabled && id ? addMenuTriggerPress(id, holder.current) : undefined), [id, enabled]);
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
              a11yHidden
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
