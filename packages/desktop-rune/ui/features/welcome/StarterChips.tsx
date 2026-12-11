import { Surface } from "../../looks/seams";
import { memo, useEffect, useState } from "react";
import { useComposerNotice } from "@/features/chat/composer-notice-store";
import { platformCapabilities } from "@/platform/capabilities";
import { useT } from "@/shared/i18n";
import { DropdownMenu, Icon, Icons, MenuCheckboxItem, type IconData } from "../../kit";
import { LOOKS } from "../../looks/registry";
import { preloadFirstLook, preloadLooks, startTryOn, useLookState } from "../../looks/store";
import { CHEVRON_UP, TRY_ON_MATCH, type TryOnMenu } from "../../looks/TryOnPill";
import { derive, mixOklch, radius, useTokens, fontSize } from "../../theme";
import { catalogApp } from "@stella/contracts/catalog-apps";
import { useCatalogLaunch } from "@/shell/catalog/catalog-launch";
import { sendStarter } from "./send-starter";
import { runPersonalSetupItem, takePersonalSetupItem, usePersonalSetupDeck, usePersonalSetupThread } from "@/features/personal-setup/personal-setup";
import { recordAnonymousCount } from "@/features/anonymous-counts/record-anonymous-count";
import type { StarterTap } from "@stella/contracts/telemetry/anonymous-counts";

const DIRECT_STARTERS: readonly { id: Extract<StarterTap, "downloads" | "computer">; icon: IconData }[] = [
  { id: "downloads", icon: Icons.stella.FolderOpen },
  { id: "computer", icon: Icons.stella.Monitor },
];

export const STARTER_CHIPS_AVAILABLE = platformCapabilities.localFiles;

/** The person's own suggestions fill the two places of the generic starters: their first App, then the change to Stella (or a second App). */
const setupChips = <T extends { kind: "app" | "change" }>(deck: readonly T[]): T[] => {
  const app = deck.find((item) => item.kind === "app");
  const change = deck.find((item) => item.kind === "change");
  const rest = deck.filter((item) => item !== app && item !== change);
  return [app, change, ...rest].filter((item): item is T => item !== undefined).slice(0, 2);
};

const NARROW_W = 600;
const CHIPS_MB = 10;

function useStarterLook() {
  const t = useTokens();
  return derive(t, "starter-chips", (k) => ({
    fill: mixOklch(k.c.foreground, k.dark ? 4 : 2, "transparent"),
    hover: mixOklch(k.c.foreground, k.dark ? 9 : 6, "transparent"),
    border: mixOklch(k.c.border, 80, "transparent"),
  }));
}

/** `onHeight`: the room the chips take above the composer (0 while they show nothing). */
export const StarterChips = memo(function StarterChips({ conversationId, menuOpen, setMenuOpen, onHeight }: { conversationId: string | null; onHeight?: (height: number) => void } & TryOnMenu) {
  const t = useT();
  const { worn } = useLookState();
  const tokens = useTokens();
  const look = useStarterLook();
  const notice = useComposerNotice(conversationId);
  const catalog = useCatalogLaunch();
  const deck = usePersonalSetupDeck();
  // While the setup walks through its steps in the chat, that is the one thing to choose from; its own chips follow.
  const setupStepping = usePersonalSetupThread()?.phase === "result";
  const hidden = Boolean(notice) || setupStepping;
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (hidden) onHeight?.(0);
  }, [hidden, onHeight]);
  useEffect(() => () => onHeight?.(0), [onHeight]);
  if (hidden) return null;

  const lookLabel = t("app.chat.starters.look.label");
  // Beside a catalog App this install came with, the first starters are ways to make that App the person's own.
  const appStarters = catalogApp(catalog?.id)?.starters ?? [];
  // After "Have {AI} set up Stella", the person's own suggestions they haven't used yet take the place of the generic ones.
  const starters: { id: string; icon: IconData; label: string; prompt: string; tap: StarterTap; catalogId?: string; deckId?: string }[] = appStarters.length
    ? appStarters.map((starter, index) => ({ id: `app-${index}`, icon: Icons.stella.AppWindowMac, label: starter.label, prompt: starter.prompt, tap: "app" }))
    : deck.length
      ? setupChips(deck).map((item) => ({
          id: `setup-${item.id}`,
          icon: item.kind === "change" ? Icons.stella.Sparkles : Icons.stella.AppWindowMac,
          label: item.title,
          prompt: item.prompt,
          tap: "setup" as const,
          deckId: item.id,
          ...(item.catalogId ? { catalogId: item.catalogId } : {}),
        }))
      : DIRECT_STARTERS.map((starter) => ({ id: starter.id, icon: starter.icon, label: t(`app.chat.starters.${starter.id}.label`), prompt: t(`app.chat.starters.${starter.id}.prompt`), tap: starter.id }));

  return (
    <row id="starter-chips" w="full" justify="center" px={narrow ? 8 : 48} mb={CHIPS_MB} onSize={(r) => {
        setNarrow(r.w < NARROW_W);
        onHeight?.(r.h + CHIPS_MB);
      }}>
      <row role="group" label={t("app.chat.starters.label")} w="full" maxW={800} minW={0} justify="center" wrap gap={8} enter={{ opacity: 0, y: 6, dur: 0.24, bounce: 0 }} exit="fade">
        {starters.map((starter) => {
          const label = starter.label;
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
              onPress={() => {
                if (!starter.deckId) {
                  sendStarter(starter.prompt, starter.tap);
                  return;
                }
                takePersonalSetupItem(starter.deckId);
                runPersonalSetupItem(starter, (text) => sendStarter(text, starter.tap));
              }}
            >
              <Icon icon={starter.icon} size={14} strokeWidth={1.75} color={tokens.c.textMuted} hoverColor={tokens.c.textStrong} />
              <text size={fontSize.base} lineHeight={17} weight={500} color={tokens.c.textBase} hoverColor={tokens.c.textStrong} nowrap>
                {label}
              </text>
            </Surface>
          );
        })}
        <DropdownMenu
          id="starter-look-menu"
          open={menuOpen}
          onOpenChange={(open) => {
            if (open) preloadLooks();
            setMenuOpen(open);
          }}
          side="top"
          align="center"
          sideOffset={8}
          minW={200}
          trigger={(trigger) => (
            <Surface slot="chip" as="row"
              id={trigger.id}
              role="button"
              focusable
              hoverGroup
              cursor="pointer"
              label={lookLabel}
              expanded={trigger.open}
              matched={TRY_ON_MATCH}
              h={34}
              pl={13}
              pr={11}
              align="center"
              gap={7}
              radius={radius.full}
              fill={trigger.open ? look.hover : look.fill}
              border={look.border}
              hoverFill={look.hover}
              focusFill={look.hover}
              hoverBorder={tokens.c.borderStrong}
              focusRing={{ width: 2, offset: 0, color: tokens.c.ring }}
              pressScale={0.97}
              onHover={(inside) => {
                if (inside) preloadFirstLook();
              }}
              onPress={trigger.toggle}
            >
              <Icon icon={Icons.stella.Palette} size={14} strokeWidth={1.75} color={tokens.c.textMuted} hoverColor={tokens.c.textStrong} />
              <text size={fontSize.base} lineHeight={17} weight={500} color={tokens.c.textBase} hoverColor={tokens.c.textStrong} nowrap>
                {lookLabel}
              </text>
              <Icon icon={CHEVRON_UP} size={13} strokeWidth={2} color={tokens.c.textMuted} hoverColor={tokens.c.textStrong} />
            </Surface>
          )}
        >
          {LOOKS.map((entry) => (
            <MenuCheckboxItem key={entry.id} id={`starter-look-option-${entry.id}`} checked={worn === entry.id} onCheckedChange={() => {
                recordAnonymousCount({ type: "starter_tap", starter: "look" });
                void startTryOn(entry.id);
              }}>
              {t(entry.nameKey)}
            </MenuCheckboxItem>
          ))}
        </DropdownMenu>
      </row>
    </row>
  );
});
