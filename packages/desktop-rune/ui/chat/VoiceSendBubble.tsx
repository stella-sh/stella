import { useEffect, useRef, useState } from "react";
import type { HostElement } from "../../host/reconciler";
import { useReducedMotion } from "@/shared/lib/interface-preferences";
import type { VoiceRowState } from "@/features/chat/conversation-row-types";
import { voiceSends } from "@/features/dictation/services/voice-sends";
import { useT } from "@/shared/i18n";
import { Button, Icon, Icons } from "../kit";
import { APP_TRACKING, useTokens, fontSize } from "../theme";
import { useChatSurfaceLook } from "./chat-text";
import { UserMessageBody } from "./UserMessageBody";

/** How far the stand-in words are blurred: past reading at the message's size, still a line of text. */
export const VOICE_TEXT_BLUR = 5;
/** The stand-in words' share of the text colour (blurred text spreads its ink, so it is drawn a little lighter). */
export const STAND_IN_INK = 0.78;
/** A transcript slower than this (most land in ~90–180 ms) sets the stand-in hunting for focus. */
const HUNT_DELAY_MS = 300;
/** The hunt's steps per second: stepped on the bubble alone, not every display frame. */
const HUNT_FPS = 15;
/** How far the hunt swings sharper and softer around `VOICE_TEXT_BLUR` (px), reached over its first `HUNT_EASE_IN_MS`. */
const HUNT_SWING = 1.6;
const HUNT_EASE_IN_MS = 500;

/**
 * The stand-in's blur while a slow transcript is awaited: a camera searching for focus, drawing
 * a little sharper, then softer, unevenly (two swings out of step), never sharp enough to read.
 */
function huntBlur(ms: number): number {
  const t = ms / 1000;
  const swing = Math.sin((2 * Math.PI * t) / 1.3) * 0.75 + Math.sin((2 * Math.PI * t) / 0.55 + 1.1) * 0.25;
  const ease = Math.min(1, ms / HUNT_EASE_IN_MS);
  return Math.round((VOICE_TEXT_BLUR - HUNT_SWING * swing * ease * ease) * 10) / 10;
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
 * transcript (past `HUNT_DELAY_MS`) sets the blur hunting for focus (`huntBlur`). When the
 * transcript lands, the text takes its place at the same blur and sharpens (`VOICE_TEXT_IN`). A
 * failed one shows Retry, whose own size it reports (`onRetrySize`) so the bubble is never
 * smaller than it. `h`, the field's height when the row already knows it, holds the bubble there.
 */
export function VoicePlaceholder({ id, shape, h, overflows, failed = false, onRetrySize }: { id: string; shape: string; h?: number; overflows?: boolean; failed?: boolean; onRetrySize?: (size: { w: number; h: number }) => void }) {
  const t = useT();
  const still = useReducedMotion();
  const words = useRef<HostElement | null>(null);
  useEffect(() => {
    if (still || failed) return undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const delay = setTimeout(() => {
      const startedAt = performance.now();
      timer = setInterval(() => words.current?.set({ blur: huntBlur(performance.now() - startedAt) }), 1000 / HUNT_FPS);
    }, HUNT_DELAY_MS);
    return () => {
      clearTimeout(delay);
      if (timer) clearInterval(timer);
    };
  }, [still, failed]);
  return (
    <col key="voice" w="full" minW={0} h={h}>
      <box ref={words} w="full" minW={0} inert role="img" label={t("features.dictation.voiceBubble.transcribing")} blur={failed ? undefined : VOICE_TEXT_BLUR} opacity={failed ? 0 : STAND_IN_INK}>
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
      <Button variant="ghost" size="sm" onPress={() => voiceSends.dismiss(id)}>
        {t("features.dictation.voiceBubble.remove")}
      </Button>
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
