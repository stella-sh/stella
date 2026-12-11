import type { Tokens } from "../../theme/tokens";
import { lookState } from "../store";
import type { ElementStyler } from "../types";

/**
 * The interface at rest: whether it has stepped back to let the sky forward (the idle glance), and
 * the styler that reaches every element to make it so.
 */
const host = () => (globalThis as { stella?: typeof stella }).stella;

/** How present the interface is: 1 in use, less while it rests. */
let presence = 1;
let emptyChats = 0;
let latestMessage = 0;
const listeners = new Set<() => void>();

export const rest = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
  resting: () => presence < 1,
  /** The empty chat is showing: there is nothing to read, so the sky may come forward sooner. */
  emptyChat: () => emptyChats > 0,
  latestMessage: () => latestMessage,
};

export function noteEmptyChat(shown: boolean) {
  emptyChats += shown ? 1 : -1;
}

export function noteMessage(at: number | undefined) {
  if (at && at > latestMessage) latestMessage = at;
}

const SLOW = { kind: "sequence", period: 2.4, times: 1, ease: "easeInOut" } as const;
const QUICK = { kind: "sequence", period: 0.32, times: 1, ease: "easeOut" } as const;

function stylerFor(to: number, from: number): ElementStyler {
  const fade = to === from ? undefined : { ...(to < from ? SLOW : QUICK), frames: [{ at: 0, opacity: from }, { at: 1, opacity: to }] };
  return (type, props) => {
    if (type === "text") {
      const weight = props.weight as number | undefined;
      if (weight !== undefined && weight >= 600) props.weight = weight - 100;
      return;
    }
    if (props.id === "full-body") {
      if (fade) props.loop = fade;
      if (to < 1) props.opacity = to;
      props.fadeThrough = true;
      return;
    }
    const motion = props.motion as { dur?: number; bounce?: number } | undefined;
    if (motion?.bounce) props.motion = { ...motion, bounce: 0 };
  };
}

/** The look's element styler: lighter type, no bounce, and the interface's presence. */
export const stylerOf = (_: Tokens): ElementStyler => stylerFor(presence, presence);

let fadeDone: ReturnType<typeof setTimeout> | undefined;

/**
 * The app has one element styler, and it belongs to whichever look is worn: Horizon restyles only
 * while it is that look, so a fade begun as it is taken off never lands on the look that follows.
 */
function restyle(styler: ElementStyler) {
  if (lookState().worn === "horizon") host()?.setElementStyler?.(styler);
}

/**
 * Steps the interface back to `level` (1 brings it forward again). The engine keeps drawing frames
 * for as long as an element carries a `loop`, finished or not, so the fade is taken off once it has run.
 */
export function setPresence(level: number) {
  if (level === presence) return;
  const from = presence;
  presence = level;
  clearTimeout(fadeDone);
  restyle(stylerFor(level, from));
  fadeDone = setTimeout(() => restyle(stylerFor(level, level)), (level < from ? SLOW : QUICK).period * 1000 + 150);
  for (const listener of listeners) listener();
}
