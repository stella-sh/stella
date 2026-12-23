import type { BoxProps } from "../rune";
import { onPhone } from "../shell/phone";

type Drag = Parameters<NonNullable<BoxProps["onDrag"]>>[0];

/** A zone wider than any window: a sideways swipe starting anywhere on the element is the element's. */
const WHOLE = { left: 100_000, right: 100_000 };
/** How long a drag the engine took back waits for the swipe that carries it on, which follows it in the same frame. */
const HANDOVER_MS = 50;

/** A drag taken back, its end not told yet. One finger drags at a time. */
let taken: ReturnType<typeof setTimeout> | null = null;

/**
 * What something in a view needs to be dragged. On the phone a sideways swipe anywhere on the page pulls a drawer open
 * (PhoneRoot's `edgeDrag`), and the engine gives such a swipe to the innermost element under the finger with a zone for
 * it, over any `onDrag`. So on the phone the element has a zone of its own, all of it. The finger is `onDrag`'s until it
 * has gone 12 points sideways; then the engine ends that drag cancelled and starts the swipe from where the finger
 * landed, with the same distances. `drag` hears the two as one.
 */
export function ownDrag(drag: (d: Drag) => void): Pick<BoxProps, "onDrag" | "edgeDrag" | "onEdgeDrag"> {
  if (!onPhone()) return { onDrag: drag };
  return {
    onDrag: (d) => {
      if (d.phase !== "end" || !d.cancelled) return drag(d);
      if (taken) clearTimeout(taken);
      taken = setTimeout(() => {
        taken = null;
        drag(d);
      }, HANDOVER_MS);
    },
    edgeDrag: WHOLE,
    onEdgeDrag: (d) => {
      if (d.phase === "start" && taken) {
        clearTimeout(taken);
        taken = null;
        return;
      }
      drag(d);
    },
  };
}