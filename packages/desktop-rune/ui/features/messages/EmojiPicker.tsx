import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useLocale, useT } from "@/shared/i18n";
import { Icon, Icons, Popover, fieldEdge, fieldLook, FIELD_RADIUS, type IconData } from "../../kit";
import { menuGlass } from "../../kit/menu-glass";
import { fontSize, look, radius, useTokens } from "../../theme";
import {
  emojiCatalog,
  emojiName,
  loadEmojiNames,
  rememberEmoji,
  searchEmoji,
  setSkinTone,
  SKIN_TONES,
  useEmojiNamesRevision,
  useRecentEmoji,
  useSkinTone,
  withTone,
  type EmojiEntry,
  type EmojiGroupId,
  type SkinTone,
} from "./emoji/emoji-catalog";
import { EmojiIcons } from "./emoji/emoji-icons";
import { EmoteMaker, EmoteGlyph } from "./emotes/EmoteParts";
import { rememberEmote, useSendableEmotes } from "./emotes/emotes-store";

export type EmojiPickerProps = {
  /** The id of the element the picker hangs from (the react button, the composer's emoji button). */
  anchor: string;
  open: boolean;
  onClose: () => void;
  /**
   * What was picked: one emoji, skin tone applied. A `:name:` shortcode is the other shape this hands out
   * (named picture emotes, which reactions and messages already accept); the picker has none of those yet.
   */
  onPick: (emoji: string) => void;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  id?: string;
  /** The Team whose emotes show beside the viewer's own (the open conversation's). */
  communityId?: string | null;
  /** Opens on "Make an emote" with this description. */
  makePrompt?: string | null;
};

type SectionId = "recent" | EmojiGroupId;

const COLS = 9;
const CELL = 36;
const GRID_PAD = 8;
const LABEL_H = 30;
const GRID_H = CELL * 8 + LABEL_H;
const SECTIONS_H = 34;
const WIDTH = COLS * CELL + GRID_PAD * 2 + 2;
const GLYPH = 24;
const TONE_GLYPH = 18;
const FOOTER_GLYPH = 26;
const EMPTY_GLYPH = 32;
const OVERSCAN: [number, number] = [4, 6];
const WINDOW_BEFORE = 6;
const WINDOW_AFTER = 10;
const ESCAPE = ["Escape"];
const ARROWS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape"];

const LABEL_TEXT = look(fontSize.xs, 600, { lh: 1.2, em: 0.01 });
const FOOTER_NAME = look(fontSize.sm, 600, { lh: 1.3 });
const SEARCH_TEXT = look(fontSize.base, 400, { lh: 1.45 });
const EMPTY_TEXT = look(fontSize.sm, 400, { lh: 1.45 });

const SECTION_ICONS: Record<SectionId, IconData> = {
  recent: Icons.stella.Clock,
  smileys: EmojiIcons.Smileys,
  people: EmojiIcons.People,
  nature: EmojiIcons.Nature,
  food: EmojiIcons.Food,
  travel: EmojiIcons.Travel,
  activities: EmojiIcons.Activities,
  objects: EmojiIcons.Objects,
  symbols: EmojiIcons.Symbols,
  flags: EmojiIcons.Flags,
};

const SECTION_KEYS = {
  recent: "messages.emoji.sections.recent",
  smileys: "messages.emoji.sections.smileys",
  people: "messages.emoji.sections.people",
  nature: "messages.emoji.sections.nature",
  food: "messages.emoji.sections.food",
  travel: "messages.emoji.sections.travel",
  activities: "messages.emoji.sections.activities",
  objects: "messages.emoji.sections.objects",
  symbols: "messages.emoji.sections.symbols",
  flags: "messages.emoji.sections.flags",
} as const;

const TONE_KEYS = [
  "messages.emoji.tones.default",
  "messages.emoji.tones.light",
  "messages.emoji.tones.mediumLight",
  "messages.emoji.tones.medium",
  "messages.emoji.tones.mediumDark",
  "messages.emoji.tones.dark",
] as const;

const TONE_SAMPLE = "\u270B";

type Cell = { value: string; entry: EmojiEntry };
type GridRow = { key: string; section: SectionId } & ({ kind: "label" } | { kind: "cells"; cells: Cell[]; first: number });
type Grid = { rows: GridRow[]; cells: Cell[]; cellRow: number[]; sectionRow: Map<SectionId, number> };

function buildGrid(sections: { id: SectionId; cells: Cell[] }[], labelled: boolean): Grid {
  const rows: GridRow[] = [];
  const cells: Cell[] = [];
  const cellRow: number[] = [];
  const sectionRow = new Map<SectionId, number>();
  for (const section of sections) {
    if (!section.cells.length) continue;
    sectionRow.set(section.id, rows.length);
    if (labelled) rows.push({ key: `emoji-label-${section.id}`, section: section.id, kind: "label" });
    for (let i = 0; i < section.cells.length; i += COLS) {
      const slice = section.cells.slice(i, i + COLS);
      const row: GridRow = { key: `emoji-row-${section.id}-${i / COLS}`, section: section.id, kind: "cells", cells: slice, first: cells.length };
      for (const cell of slice) {
        cells.push(cell);
        cellRow.push(rows.length);
      }
      rows.push(row);
    }
  }
  return { rows, cells, cellRow, sectionRow };
}

/** Every emoji (Unicode's set, as far as this computer's emoji font draws it) with search, sections, skin tones and recents. */
export function EmojiPicker({ anchor, open, onClose, onPick, side = "top", align = "center", id = "emoji-picker", communityId = null, makePrompt = null }: EmojiPickerProps) {
  const t = useT();
  const onOpenChange = useCallback((next: boolean) => (next ? undefined : onClose()), [onClose]);
  return (
    <Popover id={id} open={open} onOpenChange={onOpenChange} anchorTo={anchor} side={side} align={align} sideOffset={8} width={WIDTH} padded={false} dense label={t("messages.emoji.title")}>
      <PickerBody id={id} onClose={onClose} onPick={onPick} communityId={communityId} makePrompt={makePrompt} />
    </Popover>
  );
}

function PickerBody({ id, onClose, onPick, communityId, makePrompt }: { id: string; onClose: () => void; onPick: (emoji: string) => void; communityId: string | null; makePrompt: string | null }) {
  const [making, setMaking] = useState<string | null>(makePrompt);
  const emotes = useSendableEmotes(communityId);
  if (making !== null) {
    return (
      <EmoteMaker
        id={`${id}-maker`}
        initialPrompt={making}
        communityId={communityId}
        onBack={() => setMaking(null)}
        onKept={(shortcode) => {
          rememberEmote(shortcode);
          onPick(shortcode);
          onClose();
        }}
      />
    );
  }
  return <EmojiGrid id={id} onClose={onClose} onPick={onPick} emotes={emotes} onMake={setMaking} />;
}

function EmojiGrid({ id, onClose, onPick, emotes, onMake }: { id: string; onClose: () => void; onPick: (emoji: string) => void; emotes: Array<{ name: string; url: string; team: boolean }>; onMake: (prompt: string) => void }) {
  const t = useT();
  const tk = useTokens();
  const locale = useLocale();
  const namesRevision = useEmojiNamesRevision();
  const recent = useRecentEmoji();
  const tone = useSkinTone();
  const [query, setQuery] = useState("");
  const [toneOpen, setToneOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [visible, setVisible] = useState({ first: 0, last: 12 });
  const [pinnedSection, setPinnedSection] = useState<SectionId | null>(null);
  const scrollId = `${id}-grid`;
  const searching = query.trim().length > 0;
  const [emoteHover, setEmoteHover] = useState<{ name: string; url: string } | null>(null);
  const shownEmotes = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/^:|:$/gu, "");
    return q ? emotes.filter((e) => e.name.includes(q)) : emotes;
  }, [emotes, query]);

  useEffect(() => loadEmojiNames(locale), [locale]);

  const grid = useMemo(() => {
    const { groups, byGlyph } = emojiCatalog();
    if (searching) {
      const found = searchEmoji(query, locale);
      return buildGrid([{ id: "smileys", cells: found.map((entry) => ({ value: withTone(entry, tone), entry })) }], false);
    }
    const recentCells = recent.flatMap((value) => {
      const entry = byGlyph.get(value);
      return entry ? [{ value, entry }] : [];
    });
    return buildGrid(
      [{ id: "recent" as SectionId, cells: recentCells }, ...groups.map((g) => ({ id: g.id as SectionId, cells: g.entries.map((entry) => ({ value: withTone(entry, tone), entry })) }))],
      true,
    );
  }, [searching, query, locale, recent, tone, namesRevision]);

  useEffect(() => {
    setActive(0);
    setVisible({ first: 0, last: 12 });
    void stella.engine.scroll.to(scrollId, 0, { spring: 0 }).catch(() => {});
  }, [query, scrollId]);

  const pick = useCallback(
    (value: string) => {
      rememberEmoji(value);
      rememberEmote(value);
      onPick(value);
      onClose();
    },
    [onClose, onPick],
  );

  const onVisibleRows = useCallback((r: { first: number; last: number }) => {
    setVisible((prev) => (prev.first === r.first && prev.last === r.last ? prev : { first: r.first, last: r.last }));
    setPinnedSection(null);
  }, []);

  const shownSection: SectionId | null = pinnedSection ?? grid.rows[Math.min(visible.first + 1, grid.rows.length - 1)]?.section ?? null;

  const jumpTo = useCallback(
    (section: SectionId) => {
      const row = grid.sectionRow.get(section);
      if (row === undefined) return;
      void stella.engine.scroll.toKey(scrollId, grid.rows[row]!.key, 0).catch(() => {});
      const first = grid.rows[row + 1];
      if (first?.kind === "cells") setActive(first.first);
      setPinnedSection(section);
      if (!stella.pressedByKeys()) void stella.engine.focus(`${id}-search`).catch(() => {});
    },
    [grid, id, scrollId],
  );

  const moveActive = useCallback(
    (key: string) => {
      const count = grid.cells.length;
      if (!count) return;
      let next = active;
      if (key === "ArrowLeft") next = Math.max(0, active - 1);
      else if (key === "ArrowRight") next = Math.min(count - 1, active + 1);
      else {
        const rowIndex = grid.cellRow[active] ?? 0;
        const row = grid.rows[rowIndex];
        const col = row?.kind === "cells" ? active - row.first : 0;
        const step = key === "ArrowUp" ? -1 : 1;
        for (let r = rowIndex + step; r >= 0 && r < grid.rows.length; r += step) {
          const target = grid.rows[r]!;
          if (target.kind !== "cells") continue;
          next = target.first + Math.min(col, target.cells.length - 1);
          break;
        }
      }
      if (next === active) return;
      setActive(next);
      const rowIndex = grid.cellRow[next] ?? 0;
      if (rowIndex <= visible.first || rowIndex >= visible.last) {
        const above = rowIndex <= visible.first;
        const labelBefore = above && grid.rows[rowIndex - 1]?.kind === "label" ? rowIndex - 1 : rowIndex;
        void stella.engine.scroll.toKey(scrollId, grid.rows[labelBefore]!.key, above ? 0 : -(GRID_H - CELL)).catch(() => {});
      }
    },
    [active, grid, scrollId, visible],
  );

  const onKey = useCallback(
    (e: { key: string }) => {
      if (e.key === "Escape") {
        if (toneOpen) setToneOpen(false);
        else onClose();
        return;
      }
      moveActive(e.key);
    },
    [moveActive, onClose, toneOpen],
  );

  const activeCell = grid.cells[active] ?? null;
  const windowFirst = Math.max(0, visible.first - WINDOW_BEFORE);
  const windowLast = visible.last + WINDOW_AFTER;
  const sections: SectionId[] = useMemo(() => ["recent", ...emojiCatalog().groups.map((g) => g.id)], []);
  const gridH = searching ? GRID_H + SECTIONS_H : GRID_H;
  const g = menuGlass(tk);
  const f = fieldLook(tk);
  const edge = fieldEdge(tk, { focused: !toneOpen });

  return (
    <col w="full">
      <row w="full" h={50} px={10} pt={10} pb={8} gap={6} align="center">
        {toneOpen ? (
          <row id={`${id}-tones`} grow={1} h={32} gap={2} align="center" justify="between" px={4} radius={FIELD_RADIUS} fill={f.fill} border={tk.c.borderWeak} focusGroup keys={ESCAPE} onKey={() => setToneOpen(false)}>
            {SKIN_TONES.map((_, i) => (
              <box
                key={i}
                id={`${id}-tone-${i}`}
                role="radio"
                checked={tone === i}
                label={t(TONE_KEYS[i]!)}
                title={t(TONE_KEYS[i]!)}
                focusable
                autoFocus={tone === i}
                w={30}
                h={28}
                center
                radius={radius.md}
                fill={tone === i ? g.pill : undefined}
                hover={g.pill}
                onPress={() => {
                  setSkinTone(i as SkinTone);
                  setToneOpen(false);
                }}
              >
                <text size={TONE_GLYPH} lineHeight={TONE_GLYPH + 4}>
                  {TONE_SAMPLE + SKIN_TONES[i]}
                </text>
              </box>
            ))}
          </row>
        ) : (
          <row id={`${id}-search-wrapper`} grow={1} minW={0} h={32} pl={10} pr={12} gap={8} align="center" radius={FIELD_RADIUS} fill={f.fill} border={edge.border} shadows={edge.shadows}>
            <Icon icon={Icons.stella.Search} size={15} color={tk.c.textMuted} />
            <input
              id={`${id}-search`}
              value={query}
              placeholder={t("messages.emoji.search")}
              placeholderColor={tk.c.textWeaker}
              label={t("messages.emoji.search")}
              {...SEARCH_TEXT}
              color={tk.c.textStrong}
              grow={1}
              shrink
              minW={0}
              autoFocus
              enter="none"
              keys={ARROWS}
              onKey={onKey}
              onInput={setQuery}
              onSubmit={() => {
                if (shownEmotes[0] && searching) pick(`:${shownEmotes[0].name}:`);
                else if (activeCell) pick(activeCell.value);
                else if (searching) onMake(query.trim());
              }}
            />
          </row>
        )}
        <box
          id={`${id}-make`}
          role="button"
          label={t("messages.emotes.make")}
          title={t("messages.emotes.make")}
          focusable
          w={32}
          h={32}
          center
          shrink={false}
          radius={FIELD_RADIUS}
          hover={g.pill}
          onPress={() => onMake(query.trim())}
        >
          <text size={TONE_GLYPH} lineHeight={TONE_GLYPH + 4}>
            {"\u2728"}
          </text>
        </box>
        <box
          id={`${id}-tone`}
          role="button"
          label={t("messages.emoji.skinTone")}
          title={t("messages.emoji.skinTone")}
          expanded={toneOpen}
          focusable
          w={32}
          h={32}
          center
          shrink={false}
          radius={FIELD_RADIUS}
          fill={toneOpen ? g.pill : undefined}
          hover={g.pill}
          onPress={() => setToneOpen((v) => !v)}
        >
          <text size={TONE_GLYPH} lineHeight={TONE_GLYPH + 4}>
            {TONE_SAMPLE + SKIN_TONES[tone]}
          </text>
        </box>
      </row>
      {searching ? null : (
        <row w="full" h={SECTIONS_H} px={GRID_PAD} pb={6} justify="between" align="center">
          {sections.map((section) => {
            const has = grid.sectionRow.has(section);
            const on = shownSection === section;
            return (
              <box
                key={section}
                id={`${id}-section-${section}`}
                role="tab"
                selected={on}
                label={t(SECTION_KEYS[section])}
                title={t(SECTION_KEYS[section])}
                disabled={!has}
                focusable={has}
                w={30}
                h={28}
                center
                radius={radius.md}
                fill={on ? g.pill : undefined}
                hover={has ? g.pill : undefined}
                opacity={has ? 1 : 0.35}
                motion={{ dur: 0.12 }}
                onPress={has ? () => jumpTo(section) : undefined}
              >
                <Icon icon={SECTION_ICONS[section]} size={17} color={on ? tk.c.textStrong : tk.c.textMuted} />
              </box>
            );
          })}
        </row>
      )}
      <EmoteStrip id={id} emotes={shownEmotes} onPick={pick} onHover={setEmoteHover} hoverFill={g.pill} />
      <box w="full" h={1} fill={tk.c.borderWeak} />
      {grid.cells.length === 0 ? (
        <col id={`${id}-empty`} w="full" h={gridH} center gap={6}>
          <text size={EMPTY_GLYPH} lineHeight={EMPTY_GLYPH + 6}>
            {"\u{1F50E}"}
          </text>
          <text {...EMPTY_TEXT} color={tk.c.textWeak}>
            {t("messages.emoji.noResults")}
          </text>
          <box id={`${id}-make-from`} role="button" focusable mt={6} px={12} h={30} center radius={radius.lg} fill={g.pill} onPress={() => onMake(query.trim())}>
            <text {...EMPTY_TEXT} color={tk.c.textStrong} nowrap>
              {t("messages.emotes.makeFrom", { prompt: query.trim() })}
            </text>
          </box>
        </col>
      ) : (
        <col id={scrollId} w="full" h={gridH} scrollY noScrollAnchor px={GRID_PAD} pb={GRID_PAD}>
          <list role="grid" label={t("messages.emoji.title")} w="full" estimate={CELL} overscan={OVERSCAN} growth={false} onVisibleRows={onVisibleRows}>
            {grid.rows.map((row, index) =>
              index < windowFirst || index > windowLast ? (
                <box key={row.key} id={row.key} w="full" h={row.kind === "label" ? LABEL_H : CELL} />
              ) : row.kind === "label" ? (
                <SectionLabel key={row.key} id={row.key} label={t(SECTION_KEYS[row.section])} />
              ) : (
                <CellRow key={row.key} id={row.key} cells={row.cells} first={row.first} active={active >= row.first && active < row.first + row.cells.length ? active - row.first : -1} locale={locale} onHover={setActive} onPick={pick} hoverFill={g.pill} />
              ),
            )}
          </list>
        </col>
      )}
      <row id={`${id}-footer`} w="full" h={48} px={14} gap={10} align="center" border={tk.c.borderWeak} borderSides={[1, 0, 0, 0]}>
        {emoteHover ? (
          <>
            <EmoteGlyph url={emoteHover.url} size={FOOTER_GLYPH} />
            <text {...FOOTER_NAME} color={tk.c.textStrong} grow={1} shrink minW={0} nowrap truncate>
              {`:${emoteHover.name}:`}
            </text>
          </>
        ) : activeCell ? (
          <>
            <text size={FOOTER_GLYPH} lineHeight={FOOTER_GLYPH + 4} shrink={false}>
              {activeCell.value}
            </text>
            <text {...FOOTER_NAME} color={tk.c.textStrong} grow={1} shrink minW={0} nowrap truncate>
              {capitalize(emojiName(activeCell.entry, locale))}
            </text>
          </>
        ) : null}
      </row>
    </col>
  );
}

const capitalize = (s: string) => (s ? s[0]!.toLocaleUpperCase() + s.slice(1) : s);

const SectionLabel = memo(function SectionLabel({ id, label }: { id: string; label: string }) {
  const tk = useTokens();
  return (
    <row id={id} w="full" h={LABEL_H} px={4} pt={8} align="center">
      <text {...LABEL_TEXT} color={tk.c.textWeak} nowrap truncate>
        {label}
      </text>
    </row>
  );
});

const CellRow = memo(function CellRow({ id, cells, first, active, locale, onHover, onPick, hoverFill }: { id: string; cells: Cell[]; first: number; active: number; locale: ReturnType<typeof useLocale>; onHover: (index: number) => void; onPick: (value: string) => void; hoverFill: string }) {
  return (
    <row id={id} w="full" h={CELL} role="row">
      {cells.map((cell, i) => (
        <box
          key={cell.entry.glyph}
          id={`${id}-${i}`}
          role="gridcell"
          label={emojiName(cell.entry, locale) || cell.value}
          selected={i === active}
          w={CELL}
          h={CELL}
          center
          radius={radius.lg}
          fill={i === active ? hoverFill : undefined}
          onHover={(inside) => {
            if (inside) onHover(first + i);
          }}
          onPress={() => onPick(cell.value)}
        >
          <text size={GLYPH} lineHeight={GLYPH + 4}>
            {cell.value}
          </text>
        </box>
      ))}
    </row>
  );
});
const STRIP_ROWS = 2;

/** The viewer's emotes, then the Team's, above the standard emoji. */
const EmoteStrip = memo(function EmoteStrip({ id, emotes, onPick, onHover, hoverFill }: { id: string; emotes: Array<{ name: string; url: string; team: boolean }>; onPick: (value: string) => void; onHover: (emote: { name: string; url: string } | null) => void; hoverFill: string }) {
  if (emotes.length === 0) return null;
  const rows = Math.min(STRIP_ROWS, Math.ceil(emotes.length / COLS));
  return (
    <col id={`${id}-emotes`} w="full" h={rows * CELL + 4} scrollY px={GRID_PAD} pb={4}>
      <row w="full" wrap>
        {emotes.map((e) => (
          <box
            key={`${e.team ? "t" : "m"}:${e.name}`}
            id={`${id}-emote-${e.name}`}
            role="button"
            label={`:${e.name}:`}
            focusable
            w={CELL}
            h={CELL}
            center
            radius={radius.lg}
            hover={hoverFill}
            onHover={(inside) => onHover(inside ? e : null)}
            onPress={() => onPick(`:${e.name}:`)}
          >
            <EmoteGlyph url={e.url} size={GLYPH + 4} />
          </box>
        ))}
      </row>
    </col>
  );
});
