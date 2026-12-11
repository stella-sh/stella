import { memo, useEffect, useRef, useState } from "react";
import { useT } from "@/shared/i18n";
import { DropdownMenu, Icon, Icons, MenuCheckboxItem } from "../kit";
import type { IconData } from "../kit/icons";
import type { KeyEvent } from "../rune";
import { chromeGlass } from "../shell/glass";
import { derive, mixOklch, useOwnTokens, type Tokens } from "../theme";
import { LOOKS, lookEntry } from "./registry";
import { dismissKeptNotice, keepLook, setKeptLook, undoTryOn, useLookState, wearTryOn } from "./store";

/** The id the "Change how Stella looks" chip and this pill share, so one grows out of the other. */
export const TRY_ON_MATCH = "look-try-on";

const H = 42;
const BUTTON_H = 30;
/** The menu's trigger fits the look's name, from here up. */
const NAME_MIN_W = 112;

/** Points at the menu, which opens upward. */
const CHEVRON_UP: IconData = {
  name: "look-try-on/chevron-up",
  view: 24,
  body: '<path d="m6.5 14.75 5.5-5.5 5.5 5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
};

/** Matches the starter chips' row, which this pill takes the place of. */
const NARROW_W = 600;

const pillLook = (t: Tokens) =>
  derive(t, "look-try-on", (k) => ({
    hover: mixOklch(k.c.foreground, k.dark ? 12 : 8, "transparent"),
    press: mixOklch(k.c.foreground, k.dark ? 18 : 12, "transparent"),
    rule: mixOklch(k.c.foreground, k.dark ? 18 : 14, "transparent"),
    keep: k.c.textStrong,
    keepHover: mixOklch(k.c.textStrong, 86, k.c.background),
    keepText: k.c.background,
  }));

/** The i18n key of a look's name; Stella's own look for null. */
export const lookNameKey = (id: string | null) => lookEntry(id)?.nameKey ?? "app.looks.names.original";

/**
 * Trying looks on: pick one from the menu that opens upward from the pill, then keep the one being
 * worn or go back to Stella's default look. It sits where the starter chips were and stays Stella's own glass under
 * every look, so the control that changes everything is the one thing that doesn't change.
 */
const TryOnPill = memo(function TryOnPill({ narrow, menuOpen, setMenuOpen }: { narrow: boolean } & TryOnMenu) {
  const t = useT();
  const tokens = useOwnTokens();
  const { worn, tryOn, keptAt } = useLookState();
  const glass = chromeGlass(tokens).controls;
  const c = pillLook(tokens);
  const focused = useRef(false);

  // The line after Keep leaves when the user gets on with something.
  useEffect(() => {
    if (keptAt === null) return;
    return () => dismissKeptNotice();
  }, [keptAt]);

  if (!tryOn && keptAt === null) return null;

  const frame = { fx: glass.fx, fill: glass.fill, border: glass.border, shadows: glass.shadows };

  if (!tryOn) {
    return (
      <>
        <row
          id="look-kept"
          noLook
          role="status"
          matched={TRY_ON_MATCH}
          h={H}
          maxW="full"
          minW={0}
          pl={14}
          pr={18}
          gap={9}
          align="center"
          radius={H / 2}
          {...frame}
          enter={{ scale: 0.96, dur: 0.2 }}
          cursor="pointer"
          onPress={dismissKeptNotice}
        >
          <Icon icon={Icons.stella.Check} size={15} strokeWidth={2} color={tokens.c.textStrong} />
          <text noLook size={13} lineHeight={18} weight={500} color={tokens.c.textStrong} family="Manrope" truncate>
            {t("app.looks.kept")}
          </text>
        </row>
      </>
    );
  }

  const name = t(lookNameKey(worn));
  const onKey = (e: KeyEvent) => {
    if (e.key === "Escape") void undoTryOn();
    else if (e.key === "Enter" && focused.current) void keepLook();
  };

  return (
    <>
      <row
        id="look-try-on"
        noLook
        role="group"
        label={t("app.looks.tryingOn")}
        matched={TRY_ON_MATCH}
        h={H}
        px={6}
        gap={2}
        align="center"
        radius={H / 2}
        {...frame}
        enter={{ scale: 0.96, dur: 0.2 }}
        keys={["Escape"]}
        onKey={onKey}
        onFocusWithin={(within) => (focused.current = within)}
      >
        <DropdownMenu
          id="look-menu"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          side="top"
          align="start"
          sideOffset={(H - BUTTON_H) / 2 + 8}
          minW={200}
          trigger={(trigger) => (
            <row
              id={trigger.id}
              noLook
              role="button"
              focusable
              cursor="pointer"
              label={t("app.looks.title")}
              expanded={trigger.open}
              minW={NAME_MIN_W}
              maxW={narrow ? 150 : 220}
              h={BUTTON_H}
              pl={14}
              pr={10}
              gap={6}
              align="center"
              radius={BUTTON_H / 2}
              fill={trigger.open ? c.hover : undefined}
              hoverFill={c.hover}
              pressFill={c.press}
              focusFill={c.hover}
              pressScale={0.97}
              focusRing={{ width: 2, offset: 0, color: tokens.c.ring }}
              onPress={trigger.toggle}
            >
              <row noLook grow={1} minW={0} h={BUTTON_H} align="center" clip={0}>
                <text key={worn ?? "original"} noLook size={13.5} lineHeight={18} weight={600} color={tokens.c.textStrong} family="Manrope" nowrap truncate enter={{ opacity: 0, y: 4, dur: 0.22, bounce: 0 }}>
                  {name}
                </text>
              </row>
              <Icon icon={CHEVRON_UP} size={15} strokeWidth={2} color={tokens.c.textBase} />
            </row>
          )}
        >
          {LOOKS.map((look) => (
            <MenuCheckboxItem key={look.id} id={`look-option-${look.id}`} checked={worn === look.id} onCheckedChange={() => void wearTryOn(look.id)}>
              {t(look.nameKey)}
            </MenuCheckboxItem>
          ))}
        </DropdownMenu>
        <box noLook w={1} h={18} mx={8} fill={c.rule} />
        <row
          id="look-keep"
          noLook
          role="button"
          focusable
          cursor="pointer"
          label={t("app.looks.keep")}
          h={BUTTON_H}
          px={14}
          center
          radius={BUTTON_H / 2}
          fill={c.keep}
          hoverFill={c.keepHover}
          pressScale={0.96}
          focusRing={{ width: 2, offset: 1, color: tokens.c.ring }}
          onPress={() => void keepLook()}
        >
          <text noLook size={13} lineHeight={18} weight={600} color={c.keepText} family="Manrope" nowrap>
            {t("app.looks.keep")}
          </text>
        </row>
        <row
          id="look-default"
          noLook
          role="button"
          focusable
          cursor="pointer"
          label={t("app.looks.default")}
          h={BUTTON_H}
          px={12}
          center
          radius={BUTTON_H / 2}
          hoverFill={c.hover}
          pressFill={c.press}
          focusFill={c.hover}
          pressScale={0.96}
          focusRing={{ width: 2, offset: 0, color: tokens.c.ring }}
          onPress={() => void setKeptLook(null)}
        >
          <text noLook size={13} lineHeight={18} weight={500} color={tokens.c.textBase} family="Manrope" nowrap>
            {t("app.looks.default")}
          </text>
        </row>
      </row>
    </>
  );
});

/** Whether the pill's look menu is open, held by the stack so the line above can step aside for it. */
export type TryOnMenu = { menuOpen: boolean; setMenuOpen: (open: boolean) => void };

/** The pill in the above-composer stack, at the starter chips' own margins. */
export function TryOnRow(menu: TryOnMenu) {
  const [narrow, setNarrow] = useState(false);
  return (
    <row id="look-try-on-row" w="full" justify="center" px={narrow ? 8 : 48} mb={10} onSize={(r) => setNarrow(r.w < NARROW_W)}>
      <TryOnPill narrow={narrow} {...menu} />
    </row>
  );
}
