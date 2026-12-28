/// <reference path="../../../../js/natives.d.ts" />
import { useState } from "react";
import { useT } from "@/shared/i18n";
import { Icon } from "../../../../../desktop-rune/ui/kit";
import { alpha, readablePlaceholder, useTokens, type Tokens } from "../../../../../desktop-rune/ui/theme";
import type { Glass } from "../../../../../desktop-rune/host/rune-jsx/props";
import type { Material } from "../../../../../desktop-rune/ui/kit/legible-glass";
import { chromeGlass } from "../../../../../desktop-rune/ui/shell/glass";
import { phoneMenu, type PhoneMenuItem } from "../../ask";
import { useWindowSize } from "../../stage";
import { glyph } from "../../icons";
import { rt, useRn } from "../../kit";
import type { SortOrder, SourceFilter } from "./model";

// packages/mobile FilesPage's bottom stack: the glass search field and the round filter button
// beside it, riding up with the keyboard (KeyboardStickyView). The button opens the source filter
// and sort order as one menu: iOS's own Liquid Glass button menu, as the RN app's NativeMenu is.

const SEARCH_HEIGHT = 48;
export const SEARCH_STACK_HEIGHT = SEARCH_HEIGHT;
/** How far above the stack the files start fading into the page's background. */
const SCRIM_TAIL = 28;
/** How far below the stack the scrim reaches: over the bottom bar's own fade, to where its fill is solid. */
const SCRIM_BELOW = 24;
const BUTTON_ID = "phone-files-filter";

type Choice = PhoneMenuItem & { onPress: () => void };

const SEARCH_LOOK = rt(17, 500, -0.2);
const STACK_GAP = 10;

/**
 * The field's glass, drawing the filter button's circle as its second shape: the composer's tint
 * and edge on both, one surface as the chat's composer and its scroll button are, with no shadow:
 * over the page's own background, faded in under the stack, it only drew a grey halo. The button
 * had glass of its own, which drew nothing beside the field's in this page (only its glyph showed,
 * lost over a white thumbnail). A merge radius under the gap keeps the two shapes apart.
 */
function searchGlass(t: Tokens, buttonAt: number): Material {
  const m = chromeGlass(t).composer;
  const fx = m.fx as { glass: Glass } | undefined;
  if (!fx) return m;
  return { ...m, fx: { glass: { ...fx.glass, shadow: 0, merge: { x: buttonAt, y: 0, w: SEARCH_HEIGHT, h: SEARCH_HEIGHT, radius: SEARCH_HEIGHT / 2 }, unionK: 2 } } };
}

function FilterButton({ open, narrowed, onPress }: { open: boolean; narrowed: boolean; onPress: () => void }) {
  const t = useTokens();
  const tr = useT();
  // Its glass is the field's second shape (searchGlass); a solid surface under Reduce Transparency is its own.
  const m = chromeGlass(t).composer;
  return (
    <box id={BUTTON_ID} role="button" label={tr("mobile.activityHub.files.filterLabel")} expanded={open} focusable w={SEARCH_HEIGHT} h={SEARCH_HEIGHT} radius={SEARCH_HEIGHT / 2} center fill={m.fill} border={m.border} pressScale={0.92} onPress={onPress}>
      <Icon icon={glyph("filter")} size={18} color={narrowed ? t.c.primary : t.c.textStrong} />
    </box>
  );
}

export function SearchStack({
  active,
  bottom,
  query,
  onQuery,
  onFocus,
  sources,
  source,
  onSource,
  sort,
  onSort,
  sourceLabel,
}: {
  active: boolean;
  bottom: number;
  query: string;
  onQuery: (next: string) => void;
  onFocus: (on: boolean) => void;
  sources: readonly Exclude<SourceFilter, "all">[];
  source: SourceFilter;
  onSource: (next: SourceFilter) => void;
  sort: SortOrder;
  onSort: (next: SortOrder) => void;
  sourceLabel: (source: SourceFilter) => string;
}) {
  const t = useTokens();
  const c = useRn();
  const tr = useT();
  const [menuOpen, setMenuOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  // The field's width before it is first measured: the stack's (24 pt from each side) less the button.
  const windowW = useWindowSize().w;
  const [fieldW, setFieldW] = useState<number | null>(null);
  const glass = searchGlass(t, (fieldW ?? windowW - 48 - SEARCH_HEIGHT - STACK_GAP) + STACK_GAP);
  const narrowed = source !== "all" || sort !== "newest";
  const choices: Choice[] = [
    { id: "all", label: sourceLabel("all"), selected: source === "all", onPress: () => onSource("all") },
    ...sources.map((s): Choice => ({ id: s, label: sourceLabel(s), selected: source === s, icon: s === "cloud" ? "cloud" : "desktopcomputer", onPress: () => onSource(s) })),
    { id: "newest", label: tr("mobile.activityHub.files.sortNewest"), selected: sort === "newest", separatorBefore: true, onPress: () => onSort("newest") },
    { id: "oldest", label: tr("mobile.activityHub.files.sortOldest"), selected: sort === "oldest", onPress: () => onSort("oldest") },
    { id: "name", label: tr("mobile.activityHub.files.sortName"), selected: sort === "name", onPress: () => onSort("name") },
  ];
  const openFilter = () => {
    setMenuOpen(true);
    void phoneMenu(BUTTON_ID, choices, tr("mobile.common.cancel"))
      .then((picked) => choices.find((choice) => choice.id === picked)?.onPress())
      .finally(() => setMenuOpen(false));
  };
  const bg = t.c.background;
  const span = SCRIM_TAIL + SEARCH_HEIGHT + SCRIM_BELOW;
  const at = (y: number) => y / span;
  return (
    <>
      {/* While the field has the keyboard, a tap on the files only puts the keyboard away: the tap
          that ends a search never opens the file under it. */}
      {active && focused ? (
        <box id="phone-files-search-shield" absolute={{ left: 0, right: 0, top: 0, bottom: 0 }} wheelScrolls="phone-files-scroll" onPress={() => __native.post(JSON.stringify({ cmd: "keyboard.dismiss" }))} />
      ) : null}
      <row id="phone-files-search-stack" absolute={{ left: 24, right: 24, bottom: bottom + 4 }} h={SEARCH_HEIGHT} gap={STACK_GAP} align="center" keyboard={{ lift: bottom }}>
        {/* The files fade into the page's background as they pass under the stack, as the chat does
            under its top bar, so the glass reads over the page and not a white thumbnail or the dark
            gutter between two (the filter's glyph vanished and the field's lens smeared them). */}
        <box
          id="phone-files-search-scrim"
          absolute={{ left: -24, right: -24, top: -SCRIM_TAIL, bottom: -SCRIM_BELOW }}
          inert
          gradient={{ angle: 180, stops: [[0, alpha(bg, 0)], [at(SCRIM_TAIL * 0.5), alpha(bg, 0.4)], [at(SCRIM_TAIL), alpha(bg, 0.86)], [at(SCRIM_TAIL + SEARCH_HEIGHT / 3), bg], [1, bg]] }}
        />
        <row id="phone-files-search" grow={1} minW={0} h={SEARCH_HEIGHT} px={16} gap={10} align="center" radius={SEARCH_HEIGHT / 2} fx={glass.fx} fill={glass.fill} border={glass.border} onSize={(size) => setFieldW((w) => (w !== null && Math.abs(w - size.w) < 0.5 ? w : size.w))}>
          <Icon icon={glyph("search")} size={16} color={c.textMuted} />
          {/* The phone's fields are native views laid over the page; one on a tab in the background would show through, so it is there only while Files is. */}
          {active ? (
            <input id="phone-files-search-input" inputMode="search" grow={1} minW={0} h={SEARCH_HEIGHT} value={query} placeholder={tr("mobile.activityHub.files.searchPlaceholder")} placeholderColor={readablePlaceholder(t)} label={tr("mobile.activityHub.files.searchPlaceholder")} {...SEARCH_LOOK} color={c.text} caretColor={c.accent} onInput={onQuery} onFocus={(on) => { setFocused(on); onFocus(on); }} />
          ) : (
            <text grow={1} minW={0} {...SEARCH_LOOK} color={query ? c.text : alpha(c.textMuted, 0.8)} maxLines={1}>
              {query || tr("mobile.activityHub.files.searchPlaceholder")}
            </text>
          )}
          {query.length > 0 ? (
            <box id="phone-files-search-clear" role="button" label={tr("mobile.activityHub.search.clear")} focusable w={28} h={28} mr={-7} center pressScale={0.9} onPress={() => onQuery("")}>
              <Icon icon={glyph("xmark")} size={14} color={c.textMuted} />
            </box>
          ) : null}
        </row>
        <FilterButton open={menuOpen} narrowed={narrowed} onPress={openFilter} />
      </row>
    </>
  );
}
