import { useEffect, useRef, useState } from "react";
import type { HostElement } from "../../host/reconciler";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import type { VoiceRowState } from "@/features/chat/conversation-row-types";
import { voiceSends } from "@/features/dictation/services/voice-sends";
import { useT } from "@/shared/i18n";
import { Icon, Icons } from "../kit";
import { APP_TRACKING } from "../kit/compat";
import { useTokens, fontSize } from "../theme";
import { useChatSurfaceLook } from "./chat-text";
import { UserMessageBody } from "./UserMessageBody";

/** How far the stand-in words are blurred: past reading at the message's size, still a line of text. */
export const VOICE_TEXT_BLUR = 5;
/** The stand-in words' share of the text colour (blurred text spreads its ink, so it is drawn a little lighter). */
export const STAND_IN_INK = 0.78;
/** A transcript slower than this (most land in ~90–180 ms) sets the stand-in hunting for focus. */
const HUNT_DELAY_MS = 300;
/**
 * The hunt's steps per second. The engine eases between them (`HUNT_MOTION`): a blur set straight
 * on an element without a motion isn't drawn again until something else redraws the window, which
 * is why the hunt used to look like a still blur.
 */
const HUNT_FPS = 10;
export const HUNT_MOTION = { dur: 1.3 / HUNT_FPS, bounce: 0 } as const;
/**
 * How much sharper and softer than `VOICE_TEXT_BLUR` the hunt draws the words at its ends (px):
 * never sharp enough to read, never so soft the words melt into the bubble.
 */
const HUNT_SHARPER = 0.8;
const HUNT_SOFTER = 1.6;
/** How much more ink the words take at the hunt's ends: blur spreads ink thin, so the softer end takes the most to stay plainly there. */
const HUNT_INK_SHARPER = 0.04;
const HUNT_INK_SOFTER = 0.16;
/** The hunt reaches its full swing over its first this many ms. */
const HUNT_EASE_IN_MS = 400;

export type HuntLook = { blur: number; opacity: number };

/**
 * The stand-in's look while a slow transcript is awaited: a camera searching for focus, drawing
 * the words sharper, then softer, unevenly (two swings out of step), never sharp enough to read.
 */
function huntLook(ms: number): HuntLook {
  const t = ms / 1000;
  const swing = Math.sin((2 * Math.PI * t) / 1.0) * 0.7 + Math.sin((2 * Math.PI * t) / 0.43 + 1.1) * 0.3;
  const p = Math.min(1, ms / HUNT_EASE_IN_MS);
  const s = swing * p * p * (3 - 2 * p);
  return {
    blur: Math.round((VOICE_TEXT_BLUR - (s > 0 ? HUNT_SHARPER : HUNT_SOFTER) * s) * 10) / 10,
    opacity: Math.round((STAND_IN_INK + (s > 0 ? HUNT_INK_SHARPER : -HUNT_INK_SOFTER) * s) * 100) / 100,
  };
}

/** Steps `target` through the hunt that began at `begunAt` until stopped. */
function runHunt(target: { current: HostElement | null }, begunAt: number): () => void {
  const timer = setInterval(() => target.current?.set(huntLook(performance.now() - begunAt)), 1000 / HUNT_FPS);
  return () => clearInterval(timer);
}

/** How the dictation's text comes sharp once its bubble has (nearly) settled. */
export const REVEAL_MOTION = { dur: 0.24, bounce: 0 } as const;

/**
 * A sent dictation's text, from the moment its transcript lands: `held`, it stays blurred as the
 * stand-in it replaced was, still (a hunt coming sharper there would read as text showing while the
 * bubble resizes), `hidden` while its bubble grows to it, and `shown` it comes sharp. Set straight
 * on the element, which eases each change (`HUNT_MOTION` while held, `REVEAL_MOTION` once shown).
 */
export function useHeldDictationText(target: { current: HostElement | null }, state: "held" | "hidden" | "shown" | null) {
  useEffect(() => {
    if (!state) return;
    target.current?.set(state === "shown" ? { blur: 0, opacity: 1 } : { blur: VOICE_TEXT_BLUR, opacity: state === "hidden" ? 0 : STAND_IN_INK });
  }, [state, target]);
}

/** Laid out when no speech was measured at all, so the bubble isn't a sliver. */
const NO_SHAPE = "message";
/** Swapped out within a frame: the stand-in and the Retry label replace each other, never overlap. */
const GONE_AT_ONCE = { opacity: 0, dur: 0.01 } as const;

/**
 * A sent dictation's bubble while its transcript isn't in (`voiceSends`): words as long as the
 * message is expected to be (`shape`), in the message's own font, size and colour, blurred past
 * reading. The text lays out like the message would, its four-line clamp and Show more
 * included, so the bubble already has the message's size and its lines their shape. A slow
 * transcript (past `HUNT_DELAY_MS`) sets the words hunting for focus (`huntLook`). When the
 * transcript lands, its text takes their place at the same blur and holds there until the bubble has
 * (nearly) settled at the text's size, then sharpens (`useHeldDictationText`). A
 * failed one shows Retry, whose own size it reports (`onRetrySize`) so the bubble is never
 * smaller than it. `h`, the field's height when the row already knows it, holds the bubble there.
 */
export function VoicePlaceholder({ id, shape, h, overflows, failed = false, onRetrySize }: { id: string; shape: string; h?: number; overflows?: boolean; failed?: boolean; onRetrySize?: (size: { w: number; h: number }) => void }) {
  const t = useT();
  const still = useReducedMotion();
  const words = useRef<HostElement | null>(null);
  useEffect(() => {
    if (still || failed) return undefined;
    let stop: (() => void) | undefined;
    const delay = setTimeout(() => {
      stop = runHunt(words, performance.now());
    }, HUNT_DELAY_MS);
    return () => {
      clearTimeout(delay);
      stop?.();
    };
  }, [still, failed]);
  return (
    <col key="voice" w="full" minW={0} h={h}>
      <box ref={words} w="full" minW={0} inert role="img" label={t("features.dictation.voiceBubble.transcribing")} blur={failed ? undefined : VOICE_TEXT_BLUR} opacity={failed ? 0 : STAND_IN_INK} motion={still ? undefined : HUNT_MOTION}>
        <UserMessageBody text={shape.trim() || NO_SHAPE} ghost={failed} standIn overflows={overflows} />
      </box>
      {failed ? (
        <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} center>
          <box shrink={false} onSize={onRetrySize ? (r) => onRetrySize({ w: Math.ceil(r.w), h: Math.ceil(r.h) }) : undefined}>
            <VoiceRetry id={id} />
          </box>
        </box>
      ) : null}
    </col>
  );
}

/** The failed dictation's bubble: pressing it transcribes the kept recording again. */
export function VoiceRetry({ id }: { id: string }) {
  const t = useT();
  const tokens = useTokens();
  const look = useChatSurfaceLook().text;
  return (
    <row key="retry" h={look.lineHeight} align="center" gap={6} px={2} exit={GONE_AT_ONCE} role="button" focusable cursor="pointer" label={t("features.dictation.voiceBubble.retryLabel")} onPress={() => voiceSends.retry(id)}>
      <Icon icon={Icons.stella.RotateCcw} size={15} color={tokens.c.chatUserBubbleText} />
      <text size={look.size} weight={500} lineHeight={look.lineHeight} tracking={APP_TRACKING} color={tokens.c.chatUserBubbleText}>
        {t("features.dictation.voiceBubble.retry")}
      </text>
    </row>
  );
}

const MARK_TEXT = { size: fontSize.sm, lineHeight: 17.4, tracking: APP_TRACKING };

/** Under a failed dictation's bubble: what happened, and the way to let it go. */
export function VoiceFailedMark({ id }: { id: string }) {
  const t = useT();
  const tokens = useTokens();
  return (
    <row justify="end" align="center" gap={6} mt={4}>
      <text {...MARK_TEXT} color={tokens.c.textMuted}>
        {t("features.dictation.voiceBubble.failed")}
      </text>
      <box role="button" focusable cursor="pointer" onPress={() => voiceSends.dismiss(id)}>
        <text {...MARK_TEXT} color={tokens.c.textMuted} hoverColor={tokens.c.foreground} underline>
          {t("features.dictation.voiceBubble.remove")}
        </text>
      </box>
    </row>
  );
}

export type VoiceMorph = {
  /** The row was a sent dictation: its bubble resizes to its text rather than at once, and its text sharpens in. */
  wasVoice: boolean;
  /** The bubble still holds the dictation's stand-in words or its Retry, not yet its text. */
  showsVoice: boolean;
};

/** A sent dictation's row: whether it was one, and whether its stand-in is still up. */
export function useVoiceMorph(voice: VoiceRowState | undefined): VoiceMorph {
  const [wasVoice, setWasVoice] = useState(Boolean(voice));
  if (voice && !wasVoice) setWasVoice(true);
  return { wasVoice: wasVoice || Boolean(voice), showsVoice: Boolean(voice) };
}
