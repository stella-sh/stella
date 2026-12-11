import { Surface } from "../../looks/seams";
import { memo, useState } from "react";
import { useComposerNotice } from "@/features/chat/composer-notice-store";
import { platformCapabilities } from "@/platform/capabilities";
import { STELLA_SEND_MESSAGE_EVENT } from "@/shared/lib/stella-send-message";
import { useT } from "@/shared/i18n";
import { Icon, Icons, type IconData } from "../../kit";
import { preloadFirstLook, startTryOn } from "../../looks/store";
import { TRY_ON_MATCH } from "../../looks/TryOnPill";
import { derive, mixOklch, radius, useTokens, fontSize } from "../../theme";

/**
 * Three starts over the composer of a chat the user hasn't written in yet. Each is something a
 * browser chatbot can't do: tidy a real folder, look inside this computer, and restyle Stella
 * itself. The first two send on tap; "Change how Stella looks" puts the first of the looks that
 * ship with Stella on at once (`ui/looks`) and turns into the pill that tries the others on.
 */
const DIRECT_STARTERS: readonly { id: "downloads" | "computer"; icon: IconData }[] = [
  { id: "downloads", icon: Icons.stella.FolderOpen },
  { id: "computer", icon: Icons.stella.Monitor },
];

/** They touch this computer, so the website (which has none of its own) leaves them out. */
export const STARTER_CHIPS_AVAILABLE = platformCapabilities.localFiles;

/** Matches COMPOSER_NARROW_W and ComposerNotice so every row above the composer shifts together. */
const NARROW_W = 600;

function sendStarter(text: string) {
  window.dispatchEvent(new CustomEvent(STELLA_SEND_MESSAGE_EVENT, { detail: { text } }));
}

function useStarterLook() {
  const t = useTokens();
  return derive(t, "starter-chips", (k) => ({
    fill: mixOklch(k.c.foreground, k.dark ? 4 : 2, "transparent"),
    hover: mixOklch(k.c.foreground, k.dark ? 9 : 6, "transparent"),
    border: mixOklch(k.c.border, 80, "transparent"),
  }));
}

export const StarterChips = memo(function StarterChips({ conversationId }: { conversationId: string | null }) {
  const t = useT();
  const tokens = useTokens();
  const look = useStarterLook();
  const notice = useComposerNotice(conversationId);
  const [narrow, setNarrow] = useState(false);
  if (notice) return null;

  const lookLabel = t("app.chat.starters.look.label");

  return (
    <row id="starter-chips" w="full" justify="center" px={narrow ? 8 : 48} mb={10} onSize={(r) => setNarrow(r.w < NARROW_W)}>
      <row role="group" label={t("app.chat.starters.label")} w="full" maxW={800} minW={0} justify="center" wrap gap={8} enter={{ opacity: 0, y: 6, dur: 0.24, bounce: 0 }} exit="fade">
        {DIRECT_STARTERS.map((starter) => {
          const label = t(`app.chat.starters.${starter.id}.label`);
          return (
            <Surface slot="chip" as="row"
              key={starter.id}
              id={`starter-chip-${starter.id}`}
              role="button"
              focusable
              hoverGroup
              cursor="pointer"
              label={label}
              h={34}
              px={13}
              align="center"
              gap={7}
              radius={radius.full}
              fill={look.fill}
              border={look.border}
              hoverFill={look.hover}
              focusFill={look.hover}
              hoverBorder={tokens.c.borderStrong}
              focusRing={{ width: 2, offset: 0, color: tokens.c.ring }}
              pressScale={0.97}
              onPress={() => sendStarter(t(`app.chat.starters.${starter.id}.prompt`))}
            >
              <Icon icon={starter.icon} size={14} strokeWidth={1.75} color={tokens.c.textMuted} hoverColor={tokens.c.textStrong} />
              <text size={fontSize.base} lineHeight={17} weight={500} color={tokens.c.textBase} hoverColor={tokens.c.textStrong} nowrap>
                {label}
              </text>
            </Surface>
          );
        })}
        <Surface slot="chip" as="row"
          id="starter-chip-look"
          role="button"
          focusable
          hoverGroup
          cursor="pointer"
          label={lookLabel}
          matched={TRY_ON_MATCH}
          h={34}
          px={13}
          align="center"
          gap={7}
          radius={radius.full}
          fill={look.fill}
          border={look.border}
          hoverFill={look.hover}
          focusFill={look.hover}
          hoverBorder={tokens.c.borderStrong}
          focusRing={{ width: 2, offset: 0, color: tokens.c.ring }}
          pressScale={0.97}
          onHover={(inside) => {
            if (inside) preloadFirstLook();
          }}
          onPress={() => void startTryOn()}
        >
          <Icon icon={Icons.stella.Palette} size={14} strokeWidth={1.75} color={tokens.c.textMuted} hoverColor={tokens.c.textStrong} />
          <text size={fontSize.base} lineHeight={17} weight={500} color={tokens.c.textBase} hoverColor={tokens.c.textStrong} nowrap>
            {lookLabel}
          </text>
        </Surface>
      </row>
    </row>
  );
});
