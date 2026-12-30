import { useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { alpha, useTokens } from "../theme";
import { BUBBLE_FEATURES, ChatVariantContext, useChatSurfaceLook, type ChatVariant } from "./chat-text";
import { CHAT_GLIDE } from "./glide";
import { CLAMP_LINES, classifyClampLines, USER_MESSAGE_TOGGLE_H } from "./UserMessageBody";
import { isUserMessageOverflowing } from "@/app/chat/user-message-clamp";

/* A sent message leaves the composer as its own bubble, on the spring the thread makes room on.
 * While there are words in the field, the composer keeps an unseen source under them, already laid out
 * the size the bubble will be. The row mounts holding its bubble's room and, before anything is drawn,
 * takes the source's `matched` id as the source leaves, so the engine flies the bubble from the words to
 * its place (rune-motion matched geometry) starting on the frame the thread starts to move. Every send
 * has a source of its own, so one sent mid-flight flies on its own. */

export type SendLiftPhase = "hold" | "fly";
type Lift = { id: string; text: string; field: string; source: string; overflows: boolean; phase: SendLiftPhase; fieldFree: boolean; landed: boolean };

export const SEND_LIFT_MOTION = CHAT_GLIDE;
/** A row that never mounts (a list that defers it) lets the words in the field go after this. */
const HOLD_LIMIT_MS = 400;
/** The field's placeholder comes back once the words have cleared it, not under them as they start to move. */
const FIELD_FREE_AFTER_MS = 110;
/** A phone's composer floats over the chat: the bubble leaves over it, and goes back under its glass once it has landed. */
export const SEND_LIFT_RAISE = 3;
const LANDED_AFTER_MS = 420;
/** How long a lift stays known after it flies; the row only needs it while it mounts. */
const FORGET_AFTER_MS = 1500;
/** More text than any clamped bubble shows. */
const SOURCE_CHARS = 4_000;

let activeField: string | null = null;
let lifts: readonly Lift[] = [];
let sourceCount = 0;
const sources = new Map<string, string>();
/** Each mounted source, and whether its bubble shows only the start of the words. */
const standing = new Map<string, boolean>();
const columnWidths = new Map<ChatVariant | undefined, number>();
const listeners = new Set<() => void>();
const beginListeners = new Set<() => void>();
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
const fieldTimer = (id: string) => `${id}:field`;
const landTimer = (id: string) => `${id}:land`;
const forget = (id: string) => {
  for (const key of [id, fieldTimer(id), landTimer(id)]) {
    const old = timers.get(key);
    if (old) clearTimeout(old);
    timers.delete(key);
  }
  if (!lifts.some((lift) => lift.id === id)) return;
  lifts = lifts.filter((lift) => lift.id !== id);
  emit();
};
const sourceOf = (field: string) => {
  let source = sources.get(field);
  if (!source) sources.set(field, (source = `send-lift:${++sourceCount}`));
  return source;
};

export const sendLift = {
  field: () => activeField,
  /** The field the person is typing in, when one window holds more than one composer. */
  noteActive(field: string) {
    activeField = field;
  },
  addField(field: string) {
    activeField ??= field;
  },
  dropField(field: string) {
    sources.delete(field);
    if (activeField === field) activeField = null;
  },
  /** The width a chat's messages are laid out in, which its bubbles are a share of. */
  noteColumn(variant: ChatVariant | undefined, width: number) {
    columnWidths.set(variant, width);
  },
  /** Whether a composer holds words to send. */
  hasWords: () => standing.size > 0,
  /** Runs in the same update as a lifted message's row, before anything is laid out for it. */
  onBegin(listener: () => void) {
    beginListeners.add(listener);
    return () => {
      beginListeners.delete(listener);
    };
  },
  /** The composer is about to clear for a sent message whose row is `id`, showing `text`. */
  begin(id: string, text: string) {
    const field = activeField;
    const source = field ? sources.get(field) : undefined;
    if (!field || !source || !standing.has(source) || !text.trim() || lifts.some((lift) => lift.id === id)) return;
    sources.delete(field);
    lifts = [...lifts, { id, text, field, source, overflows: standing.get(source)!, phase: "hold", fieldFree: false, landed: false }];
    emit();
    for (const listener of beginListeners) listener();
    schedule(id, HOLD_LIMIT_MS, () => sendLift.fly(id));
  },
  /** The row holds its bubble's room: the source leaves and the bubble flies from it, in one commit. */
  fly(id: string) {
    if (!lifts.some((lift) => lift.id === id && lift.phase === "hold")) return;
    lifts = lifts.map((lift) => (lift.id === id ? { ...lift, phase: "fly" } : lift));
    emit();
    schedule(id, FORGET_AFTER_MS, () => forget(id));
    schedule(landTimer(id), LANDED_AFTER_MS, () => {
      lifts = lifts.map((lift) => (lift.id === id ? { ...lift, landed: true } : lift));
      emit();
    });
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

/** This row's part in a lift: `hold` keeps the bubble's room without drawing it, `fly` mounts it matched to `source`. */
export function useSendLift(id: string): { phase: SendLiftPhase; source: string; overflows: boolean; landed: boolean } | null {
  const lift = useSyncExternalStore(subscribe, snapshot, snapshot).find((one) => one.id === id) ?? null;
  const held = lift?.phase === "hold";
  useLayoutEffect(() => {
    if (held) sendLift.fly(id);
  }, [held, id]);
  return lift;
}

/** Whether words sent from `field` are still leaving it: its placeholder waits, not to show through them. */
export function useSendLiftHolding(field: string): boolean {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  return all.some((lift) => lift.field === field && !lift.fieldFree);
}

/** The bubble's own ground while it flies. The engine eases a matched bubble's fill from its source's, which is clear, and the bubble's words can't be read on that. */
export function SendLiftGround({ radius, fill }: { radius: number; fill: string }) {
  return <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius} fill={fill} enter="none" exit="none" inert />;
}

function Source({ id, text, x, y, shown }: { id: string; text: string; x: number; y: number; shown: boolean }) {
  const tokens = useTokens();
  const look = useChatSurfaceLook();
  const { px, py, maxW, radius } = look.user;
  const column = columnWidths.get(useContext(ChatVariantContext));
  const [clampedH, setClampedH] = useState(0);
  const [fullH, setFullH] = useState(0);
  const mayOverflow = classifyClampLines(text, column ?? 0, look.text.size, Number.parseFloat(maxW) / 100, px) !== "never";
  const overflows = mayOverflow && clampedH > 0 && isUserMessageOverflowing({ scrollHeight: fullH, clientHeight: clampedH });
  useLayoutEffect(() => {
    standing.set(id, overflows);
  }, [id, overflows]);
  useLayoutEffect(
    () => () => {
      standing.delete(id);
    },
    [id],
  );
  const words = { ...look.text, features: BUBBLE_FEATURES, wrapAnywhere: true } as const;
  return (
    <col
      absolute={{ left: x - px, top: y - py }}
      maxW={column ? (column * Number.parseFloat(maxW)) / 100 : undefined}
      w="fit"
      px={px}
      py={py}
      radius={radius}
      fill={alpha(tokens.c.chatUserBubbleFill, 0)}
      matched={id}
      enter="none"
      exit="none"
      inert
      a11yHidden
    >
      <text {...words} maxLines={CLAMP_LINES} truncate="end" onSize={mayOverflow ? (r) => setClampedH(r.h) : undefined} color={shown ? tokens.c.textStrong : alpha(tokens.c.textStrong, 0)}>
        {text.slice(0, SOURCE_CHARS)}
      </text>
      {mayOverflow ? (
        <col absolute={{ left: px, top: 0, right: px - 1 }} h={0} clip={0} hidden inert>
          <text {...words} shrink={false} onSize={(r) => setFullH(r.h)}>
            {text.slice(0, SOURCE_CHARS)}
          </text>
        </col>
      ) : null}
      {overflows ? <box h={USER_MESSAGE_TOGGLE_H} /> : null}
    </col>
  );
}

/** What sent bubbles fly from: the field's words, unseen under the field's own until it clears and the row isn't up yet.
 * `x` and `y` are where the field's first line of text starts. */
export function SendLiftSources({ field, text, x, y }: { field: string; text: string; x: number; y: number }) {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  const held = all.filter((lift) => lift.field === field && lift.phase === "hold");
  const typed = text.trim() ? sourceOf(field) : null;
  return (
    <>
      {held.map((lift) => (
        <Source key={lift.source} id={lift.source} text={lift.text} x={x} y={y} shown />
      ))}
      {typed ? <Source key={typed} id={typed} text={text} x={x} y={y} shown={false} /> : null}
    </>
  );
}
