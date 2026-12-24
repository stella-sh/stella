import { useSyncExternalStore } from "react";
import { alpha, APP_TRACKING, fontSize, useTokens } from "../theme";
import { useChatSurfaceLook } from "./chat-text";

/* A sent message lifts out of the composer into its place in the chat, as one surface: the composer's
 * words become a stand-in (the "ghost") drawn where they were typed, the new row keeps its bubble's
 * room while that stand-in is on screen, and in the next commit the stand-in leaves as the bubble
 * mounts with the same `matched` id. The engine then flies the bubble from where the stand-in was
 * seen to its own place, fading its fill in around the words (rune-motion matched geometry). Under
 * Reduce Motion nothing lifts (the sender checks), and the engine lands a match in place anyway. One
 * stand-in per send, so a second send mid-flight flies on its own. */

type Rect = { x: number; y: number; w: number; h: number };
export type SendLiftPhase = "hold" | "fly";
type Lift = { id: string; text: string; field: string; at: Rect; phase: SendLiftPhase; fieldFree: boolean };

/** The spring the bubble rides from the composer to its row. */
export const SEND_LIFT_MOTION = { dur: 0.3, bounce: 0.12 } as const;
/** A row that never lays out (scrolled away, a list that defers rows) lets its stand-in go after this. */
const HOLD_LIMIT_MS = 400;
/** The field's placeholder comes back once the words have cleared it, not under them as they start to move. */
const FIELD_FREE_AFTER_MS = 110;
/** How long a lift stays known after it flies; the row only needs it while it mounts. */
const FORGET_AFTER_MS = 1500;

const fields = new Map<string, Rect>();
let activeField: string | null = null;
let lifts: readonly Lift[] = [];
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

const emit = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => lifts;
const schedule = (id: string, ms: number, run: () => void) => {
  const old = timers.get(id);
  if (old) clearTimeout(old);
  timers.set(id, setTimeout(() => {
    timers.delete(id);
    run();
  }, ms));
};
const forget = (id: string) => {
  for (const key of [id, fieldTimer(id)]) {
    const old = timers.get(key);
    if (old) clearTimeout(old);
    timers.delete(key);
  }
  if (!lifts.some((lift) => lift.id === id)) return;
  lifts = lifts.filter((lift) => lift.id !== id);
  emit();
};

export const sendLiftKey = (id: string) => `send-lift:${id}`;
const fieldTimer = (id: string) => `${id}:field`;

export const sendLift = {
  /** The composer field's window rect (its first line of text starts at its top left). */
  noteField(field: string, rect: Rect) {
    fields.set(field, rect);
    activeField ??= field;
  },
  field: () => activeField,
  /** The field the person is typing in, when one window holds more than one composer. */
  noteActive(field: string) {
    activeField = field;
  },
  dropField(field: string) {
    fields.delete(field);
    if (activeField === field) activeField = null;
  },
  /** The composer just cleared for a sent message whose row is `id`, showing `text`. */
  begin(id: string, text: string) {
    const field = activeField;
    const at = field ? fields.get(field) : undefined;
    if (!field || !at || !text.trim() || lifts.some((lift) => lift.id === id)) return;
    lifts = [...lifts, { id, text, field, at, phase: "hold", fieldFree: false }];
    emit();
    schedule(id, HOLD_LIMIT_MS, () => sendLift.fly(id));
  },
  /** The row's bubble has its room: the stand-in leaves and the bubble flies from it, in one commit. */
  fly(id: string) {
    if (!lifts.some((lift) => lift.id === id && lift.phase === "hold")) return;
    lifts = lifts.map((lift) => (lift.id === id ? { ...lift, phase: "fly" } : lift));
    emit();
    schedule(id, FORGET_AFTER_MS, () => forget(id));
    schedule(fieldTimer(id), FIELD_FREE_AFTER_MS, () => {
      lifts = lifts.map((lift) => (lift.id === id ? { ...lift, fieldFree: true } : lift));
      emit();
    });
  },
  /** The send was taken back (its row is gone and its words are in the composer again). */
  cancel(id: string) {
    forget(id);
  },
};

/** This row's part in a lift: `hold` keeps the bubble's room without drawing it, `fly` mounts it matched. */
export function useSendLiftPhase(id: string): SendLiftPhase | null {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  for (const lift of all) if (lift.id === id) return lift.phase;
  return null;
}

/** Whether words sent from `field` are still drawn in it as a stand-in: its placeholder waits, not to show through them. */
export function useSendLiftHolding(field: string): boolean {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  return all.some((lift) => lift.field === field && !lift.fieldFree);
}

/** The stand-ins of sends whose bubbles haven't flown yet: the field's own words where they were typed
 * (the field has already cleared under them), inside the bubble's padding and corners with its fill at
 * zero, so the flight starts where the words were and the bubble's fill grows in around them. */
export function SendLiftGhosts() {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  const tokens = useTokens();
  const surface = useChatSurfaceLook();
  const held = all.filter((lift) => lift.phase === "hold");
  if (held.length === 0) return null;
  const { px, py } = surface.user;
  return (
    <>
      {held.map((lift) => (
        <col
          key={lift.id}
          fixed
          absolute={{ left: lift.at.x - px, top: lift.at.y - py }}
          maxW={lift.at.w + px * 2}
          w="fit"
          px={px}
          py={py}
          radius={surface.user.radius}
          fill={alpha(tokens.c.chatUserBubbleFill, 0)}
          matched={sendLiftKey(lift.id)}
          enter="none"
          exit="none"
          inert
          a11yHidden
        >
          <text {...FIELD_TEXT} color={tokens.c.textStrong}>
            {lift.text}
          </text>
        </col>
      ))}
    </>
  );
}

/** The composer field's text (ComposerTextarea), so the stand-in covers its words exactly while the field clears. */
const FIELD_TEXT = { size: fontSize.md, lineHeight: fontSize.md * 1.5, tracking: APP_TRACKING } as const;