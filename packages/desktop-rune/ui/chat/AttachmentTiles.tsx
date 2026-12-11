import { createContext, Fragment, memo, useCallback, useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";
import { useT } from "@/shared/i18n";
import { derive, fontSize, layer, mixOklch, useTokens, type Tokens, radius } from "../theme";
import { ChipShell } from "./ComposerContextChips";
import { ChipPreview, useHoverPreview } from "./HoverPreview";
import { previewCard } from "./surfaces";

export const TILE_SIZE = 64;
export const ATTACHMENT_TILE_SIZE = TILE_SIZE;
const TILE_GAP = 6;

export type AttachmentTileItem = { key: string; node: ReactNode };

/**
 * A tile in a +N card says when its own lightbox covers the screen: the card drops under the
 * lightbox's scrim with the rest of the chat rather than drawing over it (previews sit above
 * lightboxes), and stays mounted so the lightbox it owns stays open.
 */
export const OverflowCardCover = createContext<((covered: boolean) => void) | null>(null);

export const tileLook = (t: Tokens) =>
  derive(t, "attachment-tile", (k) => ({
    border: k.c.border,
    fill: k.c.muted,
    hoverBorder: k.c.borderStrong,
    hoverFill: mixOklch(k.c.foreground, 6, k.c.muted),
  }));

const fitCount = (widths: readonly number[], available: number): number => {
  let used = 0;
  for (let index = 0; index < widths.length; index += 1) {
    const next = used + (index > 0 ? TILE_GAP : 0) + widths[index]!;
    const remaining = widths.length - index - 1;
    const reserve = remaining > 0 ? TILE_GAP + TILE_SIZE : 0;
    if (next + reserve > available) return index;
    used = next;
  }
  return widths.length;
};

const OverflowTile = memo(function OverflowTile({ items }: { items: AttachmentTileItem[] }) {
  const t = useT();
  const tokens = useTokens();
  const look = tileLook(tokens);
  const id = useId();
  const hover = useHoverPreview();
  const [pinned, setPinned] = useState(false);
  const [covered, setCovered] = useState(false);
  const open = pinned || hover.open || covered;
  // A file opened from the card shows in the viewer: the card goes, rather than staying over it.
  const viewing = useSyncExternalStore(fileViewer.subscribe, () => fileViewer.getSnapshot().fileId, () => null);
  useEffect(() => {
    if (viewing) setPinned(false);
  }, [viewing]);
  return (
    <>
      <box
        id={`tiles-more:${id}`}
        role="button"
        focusable
        label={t("app.chat.messageRow.showMoreChips", { count: items.length })}
        expanded={open}
        w={TILE_SIZE}
        h={TILE_SIZE}
        center
        radius={radius.xl}
        border={open ? look.hoverBorder : look.border}
        fill={open ? look.hoverFill : look.fill}
        hoverBorder={look.hoverBorder}
        hoverFill={look.hoverFill}
        cursor="pointer"
        onHover={hover.onHover}
        onPress={() => setPinned((value) => !value)}
      >
        <text size={fontSize.base} weight={600} lineHeight={fontSize.base * 1.45} features="'tnum' 1" color={tokens.c.textStrong}>
          {`+${items.length}`}
        </text>
      </box>
      <ChipPreview
        anchor={`tiles-more:${id}`}
        open={open}
        interactive
        onHover={hover.onHover}
        pad={8 + 1}
        radius={radius["2xl"]}
        modal={pinned && !covered ? { clickOutside: true } : undefined}
        onDismiss={() => setPinned(false)}
        {...previewCard(tokens)}
        raise={covered ? layer.lightbox - 1 : layer.preview}
      >
        <OverflowCardCover.Provider value={setCovered}>
          <row wrap gap={TILE_GAP} maxW={TILE_SIZE * 5 + TILE_GAP * 4} pt={4}>
            {items.map((item) => (
              <Fragment key={item.key}>{item.node}</Fragment>
            ))}
          </row>
        </OverflowCardCover.Provider>
      </ChipPreview>
    </>
  );
});

type AttachmentTileRowProps = { items: AttachmentTileItem[]; align: "start" | "end"; maxW?: `${number}%` };

export const AttachmentTileRow = memo(function AttachmentTileRow({ items, align, maxW }: AttachmentTileRowProps) {
  const [rowW, setRowW] = useState(0);
  const [widths, setWidths] = useState<Record<string, number>>({});
  const onRowSize = useCallback((r: { w: number }) => setRowW(Math.round(r.w)), []);
  if (items.length === 0) return null;
  const measured = items.map((item) => widths[item.key] ?? TILE_SIZE);
  const shownCount = rowW > 0 ? fitCount(measured, rowW) : items.length;
  const hidden = items.slice(shownCount);
  return (
    <row w="full" maxW={maxW} selfAlign={align === "end" ? "end" : "start"} justify={align} align="end" gap={TILE_GAP} pt={4} minW={0} onSize={onRowSize}>
      {items.map((item, index) => {
        const offFlow = index >= shownCount;
        return (
          <box
            key={item.key}
            shrink={false}
            absolute={offFlow ? { left: 0, top: 0 } : undefined}
            hidden={offFlow}
            inert={offFlow}
            onSize={(r) => {
              const rounded = Math.round(r.w);
              setWidths((prev) => ((prev[item.key] ?? TILE_SIZE) === rounded ? prev : { ...prev, [item.key]: rounded }));
            }}
          >
            {item.node}
          </box>
        );
      })}
      {hidden.length > 0 ? <OverflowTile items={hidden} /> : null}
    </row>
  );
});

const firstLines = (text: string): string =>
  text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 3)
    .join("\n")
    .slice(0, 160);

export const PastedTextTile = memo(function PastedTextTile({ text, preview, label, removeLabel, onRemove }: { text: string; preview: string; label: string; removeLabel?: string; onRemove?: () => void }) {
  const tokens = useTokens();
  const look = tileLook(tokens);
  const id = useId();
  const hover = useHoverPreview();
  return (
    <ChipShell removeLabel={removeLabel} onRemove={onRemove}>
      <col
        id={`pasted:${id}`}
        role="button"
        focusable
        label={label}
        title={preview ? undefined : label}
        w={TILE_SIZE}
        h={TILE_SIZE}
        pt={6 + 1}
        px={7 + 1}
        radius={radius.xl}
        clip={radius.xl}
        border={look.border}
        fill={look.fill}
        hoverBorder={look.hoverBorder}
        hoverFill={look.hoverFill}
        onHover={hover.onHover}
        onFocus={hover.onFocus}
      >
        <text size={fontSize["2xs"]} lineHeight={11.7} color={tokens.c.textWeak} maxLines={4} truncate="end">
          {firstLines(text) || label}
        </text>
      </col>
      {preview ? (
        <ChipPreview anchor={`pasted:${id}`} open={hover.open} interactive onHover={hover.onHover} w={460} maxW="100%" maxH={220} py={12 + 1} px={14 + 1} radius={radius.xl} clip={radius.xl} {...previewCard(tokens)}>
          <col scrollY grow={1} shrink minW={0} minH={0}>
            <text size={fontSize.sm} lineHeight={18} tracking={fontSize.sm * 0.01} color={tokens.c.textStrong} selectable>
              {preview}
            </text>
          </col>
        </ChipPreview>
      ) : null}
    </ChipShell>
  );
});
