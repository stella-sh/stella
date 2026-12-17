import { memo, useSyncExternalStore } from "react";
import { onServerClockMove } from "@stella/contracts/server-clock";
import { useLocale } from "@/shared/i18n";
import { formatTimestampHeader } from "@/features/chat/lib/message-time-labels";
import { Surface } from "../looks/seams";
import { fontSize, useTokens } from "../theme";
import { onPhone } from "../shell/phone";

/** `underGlass` is the desktop's fade under its top bar (Messages passes it); the phone's divider has none, its taper covers the status bar. */
export const ChatTimeDivider = memo(function ChatTimeDivider({ timestampMs }: { timestampMs: number; underGlass?: boolean }) {
  const t = useTokens();
  const locale = useLocale();
  const phone = onPhone();
  const label = useSyncExternalStore(onServerClockMove, () => formatTimestampHeader(timestampMs, locale));
  return (
    // The phone takes packages/mobile ChatPane's `timestampHeader`: 12 pt medium, 14 pt above, 10 below.
    <Surface slot="chat.day" as="row" about={{ at: timestampMs, name: label }} w="full" justify="center" {...(phone ? { pt: 14, pb: 10 } : { pt: 4, pb: 12 })}>
      <text size={phone ? fontSize.sm : fontSize.xs} weight={500} lineHeight={phone ? 16 : Math.round(fontSize.xs * 1.45 * 100) / 100} tracking={phone ? -0.1 : fontSize.xs * 0.01} features="'tnum' 1" color={t.c.textWeaker}>
        {label}
      </text>
    </Surface>
  );
});
