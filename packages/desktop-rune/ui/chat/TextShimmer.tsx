import { memo, useCallback, useMemo, useState } from "react";
import { useExclusiveAnimation } from "@/shared/hooks/use-exclusive-animation";
import { STATUS_STEP_MS, steppedLoop } from "../kit/stella-mark/tracks";
import { useTokens } from "../theme";

export const CHAT_ACTIVITY_SHIMMER_GROUP = "chat-activity";
const SHIMMER_WINDOW_FRACTION = 0.44;

type TextLook = { size: number; weight: number; lineHeight: number; tracking?: number; family?: string };

interface TextShimmerProps {
  text: string;
  look: TextLook;
  active?: boolean;
  durationMs?: number;
  exclusiveGroup?: string;
  exclusivePriority?: number;
  color?: string;
}

const easeInOut = (p: number) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);

export const TextShimmer = memo(function TextShimmer({ text, look, active = true, durationMs, exclusiveGroup, exclusivePriority = 0, color }: TextShimmerProps) {
  const t = useTokens();
  const [width, setWidth] = useState(0);
  const handleSize = useCallback((r: { w: number }) => {
    const next = Math.round(r.w);
    setWidth((prev) => (prev === next ? prev : next));
  }, []);
  const duration = useMemo(() => durationMs ?? Math.max(1400, Math.min(4000, text.length * 95)), [durationMs, text.length]);
  const shouldAnimate = useExclusiveAnimation(exclusiveGroup, active && width > 0, exclusivePriority);
  const base = color ?? t.c.textStrong;
  const feather = (width * SHIMMER_WINDOW_FRACTION) / 2;
  const loops = useMemo(() => {
    if (!width) return null;
    const sweep = Math.min(2200, Math.max(1400, duration * 0.85));
    const rest = Math.max(3000, duration * 1.5);
    const sweepSteps = Math.round(sweep / STATUS_STEP_MS);
    const steps = sweepSteps + Math.round(rest / STATUS_STEP_MS);
    const win = width * SHIMMER_WINDOW_FRACTION;
    const xs = Array.from({ length: steps }, (_, k) => (k <= sweepSteps ? -win + easeInOut(k / sweepSteps) * (width + win) : width));
    const window = steppedLoop(xs.map((x) => ({ x })), STATUS_STEP_MS, { repeat: true });
    const inner = steppedLoop(xs.map((x) => ({ x: -x })), STATUS_STEP_MS, { repeat: true });
    return window && inner ? { window, inner } : null;
  }, [duration, width]);
  return (
    <box onSize={handleSize} maxW="full" minW={0} clip={0}>
      {/* Shrinks below its own width (an ellipsis rather than a hard cut) where its row is narrower. */}
      <text {...look} color={base} nowrap truncate minW={0}>
        {text}
      </text>
      {active && shouldAnimate && loops ? (
        <box absolute={{ left: 0, top: 0, bottom: 0 }} w={width * SHIMMER_WINDOW_FRACTION} clipFade={[feather, 0, feather, 0]} loop={loops.window} inert>
          <text {...look} color={t.c.textWeaker} nowrap truncate w={width} minW={width} loop={loops.inner}>
            {text}
          </text>
        </box>
      ) : null}
    </box>
  );
});
