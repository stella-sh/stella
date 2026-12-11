import { createContext, useContext, useEffect, useRef } from "react";

/**
 * The raise of the overlay a node is drawn in (0 in the window itself). An overlay opened inside
 * another (a menu in a dialog, a confirm dialog from a popover) draws above it, whatever their
 * places in `layer`, so a dialog's scrim covers the popover it came from and a dialog's menus stay on top.
 */
export const OverlayFloor = createContext(0);

/** Where an overlay of kind `base` (a `layer` value) draws: its own layer, or above the overlay it sits in. */
export function useOverlayRaise(base: number): number {
  return Math.max(base, useContext(OverlayFloor) + 2);
}

/** The raises of the window-covering overlays open right now (dialogs, lightboxes), one entry each. */
const openModals = new Set<{ raise: number }>();

/** The highest raise among the dialogs and lightboxes open now (0 with none). */
export function topModalRaise(): number {
  let top = 0;
  for (const m of openModals) top = Math.max(top, m.raise);
  return top;
}

/**
 * Where a window-covering overlay of kind `base` (a dialog, a lightbox) draws while `open`: above
 * the overlay it sits in, and above every dialog or lightbox already open when it opened, wherever
 * that one is in the tree. A dialog a store opens beside the shell (a server or device dialog asked
 * for from Settings) so covers the dialog it was asked from. The place is kept from the moment it
 * opens: overlays opened after it go above it, not the other way round.
 */
export function useModalRaise(base: number, open: boolean): number {
  const nested = useOverlayRaise(base);
  const placed = useRef<number | null>(null);
  if (!open) placed.current = null;
  // Scrim at `raise`, panel at +1, its menus at +3: the next one opens at +3 too, like a nested one.
  else if (placed.current === null) placed.current = Math.max(nested, topModalRaise() + 3);
  const raise = placed.current ?? nested;
  useEffect(() => {
    if (!open) return;
    const entry = { raise };
    openModals.add(entry);
    return () => void openModals.delete(entry);
  }, [open, raise]);
  return raise;
}
