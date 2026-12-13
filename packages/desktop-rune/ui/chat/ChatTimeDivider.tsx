import { memo, useCallback, useState, useSyncExternalStore } from "react";
import { onServerClockMove } from "@stella/contracts/server-clock";
import { useLocale } from "@/shared/i18n";
import { formatTimestampHeader } from "@/features/chat/lib/message-time-labels";
import { Surface } from "../looks/seams";
import type { Layout } from "../rune";
import { SHELL_TOPBAR_HEIGHT } from "../shell/metrics";
import { fontSize, useTokens } from "../theme";

const DIVIDER_FADE = 12;

export const ChatTimeDivider = memo(function ChatTimeDivider({ timestampMs, underGlass }: { timestampMs: number; underGlass: boolean }) {
  const t = useTokens();
  const locale = useLocale();
  const label = useSyncExternalStore(onServerClockMove, () => formatTimestampHeader(timestampMs, locale));
  // The centered date scrolls straight into the Stella button. Fade just this line
  // before it reaches the bar, keeping its space and the messages behind the glass.
  const [opacity, setOpacity] = useState(0);
  const onLayout = useCallback(({ y }: Layout) => {
    setOpacity(Math.max(0, Math.min(1, (y - SHELL_TOPBAR_HEIGHT) / DIVIDER_FADE)));
  }, []);
  return (
    <Surface
      slot="chat.day"
      as="row"
      about={{ at: timestampMs, name: label }}
      w="full"
      justify="center"
      pt={4}
      pb={12}
      onLayout={underGlass ? onLayout : undefined}
      opacity={underGlass ? opacity : undefined}
    >
      <text size={fontSize.xs} weight={500} lineHeight={Math.round(fontSize.xs * 1.45 * 100) / 100} tracking={fontSize.xs * 0.01} features="'tnum' 1" color={t.c.textWeaker}>
        {label}
      </text>
    </Surface>
  );
});
