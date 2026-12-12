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

const VOICE_TEXT_BLUR = 5;
const STAND_IN_INK = 0.78;
const HUNT_DELAY_MS = 300;
const HUNT_FPS = 10;
const HUNT_MOTION = { dur: 1.3 / HUNT_FPS, bounce: 0 } as const;
const HUNT_SHARPER = 0.8;
const HUNT_SOFTER = 1.6;
const HUNT_INK_SHARPER = 0.04;
const HUNT_INK_SOFTER = 0.16;
const HUNT_EASE_IN_MS = 400;

export type HuntLook = { blur: number; opacity: number };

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

function runHunt(target: { current: HostElement | null }, begunAt: number): () => void {
  const timer = setInterval(() => target.current?.set(huntLook(performance.now() - begunAt)), 1000 / HUNT_FPS);
  return () => clearInterval(timer);
}

const REVEAL_MOTION = { dur: 0.24, bounce: 0 } as const;

/** Keep ink in the bubble even when the estimate was short. The resizing bubble clips the
 * still-blurred transcript at its edge; only sharpen it when the size has nearly settled. */
export function dictationTextLook(revealed: boolean, reducedMotion: boolean) {
  return {
    blur: revealed ? 0 : VOICE_TEXT_BLUR,
    opacity: revealed ? 1 : STAND_IN_INK,
    motion: reducedMotion ? undefined : REVEAL_MOTION,
  };
}

const NO_SHAPE = "message";
const GONE_AT_ONCE = { opacity: 0, dur: 0.01 } as const;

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
  wasVoice: boolean;
  showsVoice: boolean;
};

export function useVoiceMorph(voice: VoiceRowState | undefined): VoiceMorph {
  const [wasVoice, setWasVoice] = useState(Boolean(voice));
  if (voice && !wasVoice) setWasVoice(true);
  return { wasVoice: wasVoice || Boolean(voice), showsVoice: Boolean(voice) };
}
