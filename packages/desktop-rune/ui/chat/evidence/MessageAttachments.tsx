import { isRemoteConversation } from "@stella/contracts/remote-conversations";
import { memo, useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { viewAtom } from "@/platform/view-state/view-state";
import { EVIDENCE_TILE_WIDTH, isEvidenceMediaKind, type EvidenceCard } from "@stella/contracts/chat-evidence";
import { useEvidenceCards } from "@/features/chat/hooks/use-evidence-cards";
import { useT } from "@/shared/i18n";
import { derive, fontSize, mixOklch, radius, useTokens } from "../../theme";
import { MEDIA_TILE_HEIGHT, MediaTile, PendingMediaTile, pendingTileWidth } from "./MediaTile";
import { AttachmentPill } from "./AttachmentPill";
import { onPhone } from "../../shell/phone";

const TILE_GAP = 10;
const MORE_TILE_WIDTH = 76;
const EXPANDED_TILE_CAP = 48;
const REMEMBERED_EXPANSIONS = 200;
const PHONE_TILE_GAP = 8;
/** The cards a phone shows under one reply (the RN app's EVIDENCE_MEDIA_CAP). */
const PHONE_MEDIA_CAP = 8;

const expandStacks = (cards: readonly EvidenceCard[]): EvidenceCard[] =>
  cards.flatMap((card) =>
    card.kind === "stack" && card.frames && card.frames.length > 0
      ? card.frames.map((frame, index) => ({
          id: `${card.id}:${index}`,
          kind: "image" as const,
          title: frame.title,
          sourcePaths: [frame.sourcePath],
          ...(frame.thumbnail ? { thumbnail: frame.thumbnail } : {}),
        }))
      : [card],
  );

/** A tile the row shows before its files' (a View the reply made), at a media tile's height. */
export type LeadTile = { key: string; width: number; node: ReactNode };
type RowTile = { key: string; width: number; node: ReactNode };

const fittingCount = (tiles: readonly RowTile[], width: number): number => {
  if (width <= 0) return tiles.length;
  let used = 0;
  for (let index = 0; index < tiles.length; index += 1) {
    const next = used + (index > 0 ? TILE_GAP : 0) + tiles[index]!.width;
    const reserve = tiles.length - index - 1 > 0 ? TILE_GAP + MORE_TILE_WIDTH : 0;
    if (next + reserve > width) return index;
    used = next;
  }
  return tiles.length;
};

const chosenExpansion = viewAtom<Record<string, boolean>>("chat.attachmentsExpanded", {});
const chooseExpansion = (key: string, expanded: boolean) => {
  chosenExpansion.set((chosen) => Object.fromEntries([...Object.entries(chosen).filter(([known]) => known !== key), [key, expanded] as const].slice(-REMEMBERED_EXPANSIONS)));
};
const NOOP_SUBSCRIBE = () => () => {};
const useExpanded = (key: string | undefined, fallback: boolean): boolean =>
  useSyncExternalStore(
    key ? chosenExpansion.subscribe : NOOP_SUBSCRIBE,
    () => (key ? chosenExpansion.get()[key] : undefined) ?? fallback,
    () => fallback,
  );

const ToggleTile = memo(function ToggleTile({ label, text, expanded, onPress }: { label: string; text: string; expanded: boolean; onPress: () => void }) {
  const tokens = useTokens();
  const look = derive(tokens, "attachment-strip:more", (k) => ({ hover: mixOklch(k.c.foreground, 8, k.c.surfaceInset) }));
  return (
    <box
      role="button"
      focusable
      label={label}
      title={label}
      expanded={expanded}
      shrink={false}
      w={expanded ? undefined : MORE_TILE_WIDTH}
      minW={MORE_TILE_WIDTH}
      h={MEDIA_TILE_HEIGHT}
      px={expanded ? 14 + 1 : 1}
      center
      radius={radius.lg}
      fill={tokens.c.surfaceInset}
      hoverFill={look.hover}
      border={tokens.c.panelSurfaceBorder}
      cursor="pointer"
      focusRing={{ color: tokens.c.ring, width: 2, offset: 0 }}
      onPress={onPress}
    >
      <text
        size={expanded ? fontSize.sm : fontSize.lg}
        weight={expanded ? 500 : 600}
        features="'tnum' 1"
        color={expanded ? tokens.c.textMuted : tokens.c.textStrong}
      >
        {text}
      </text>
    </box>
  );
});

const NO_DRIVE_CARDS: readonly EvidenceCard[] = [];
const NO_LEAD: readonly LeadTile[] = [];
const NO_PENDING: readonly string[] = [];

export const MessageAttachments = memo(function MessageAttachments({
  filePaths,
  part,
  driveCards = NO_DRIVE_CARDS,
  lead = NO_LEAD,
  pending = NO_PENDING,
  expansionKey,
  expandedByDefault = false,
  conversationId = null,
}: {
  filePaths: string[];
  part: "media" | "documents";
  driveCards?: readonly EvidenceCard[];
  /** Tiles that open the media row, ahead of its files: the reply's Views. */
  lead?: readonly LeadTile[];
  /** Drive files whose cards are still being read: each holds its card's place until it comes. */
  pending?: readonly string[];
  expansionKey?: string;
  expandedByDefault?: boolean;
  /** The chat showing these files, which may read them from another computer. */
  conversationId?: string | null;
}) {
  const t = useT();
  const tokens = useTokens();
  const expanded = useExpanded(expansionKey, expandedByDefault);
  const [showEverything, setShowEverything] = useState(false);
  const [rowWidth, setRowWidth] = useState(0);
  const { cards, overflowCount } = useEvidenceCards(filePaths, conversationId);
  const driveOwner = isRemoteConversation(conversationId) ? conversationId : null;

  const { media, documents } = useMemo(() => {
    const media: EvidenceCard[] = [];
    const documents: EvidenceCard[] = [];
    for (const card of expandStacks(cards)) {
      if (isEvidenceMediaKind(card.kind) && card.kind !== "audio") media.push(card);
      else if (card.kind === "audio" && card.peaks) media.push(card);
      else if (card.kind === "page" && card.thumbnail) media.push(card);
      else documents.push(card);
    }
    media.push(...driveCards);
    return { media, documents };
  }, [cards, driveCards]);

  const tiles: RowTile[] = useMemo(
    () =>
      part === "media"
        ? [
            ...lead,
            ...media.map((card) => ({ key: card.id, width: EVIDENCE_TILE_WIDTH[card.kind], node: <MediaTile card={card} driveOwner={driveOwner} /> })),
            ...pending.map((drivePath) => ({ key: `pending:${drivePath}`, width: pendingTileWidth(drivePath), node: <PendingMediaTile drivePath={drivePath} /> })),
          ]
        : [],
    [part, lead, media, driveOwner, pending],
  );

  const rowCount = fittingCount(tiles, rowWidth);
  const collapsible = rowCount < tiles.length;
  const wrapped = expanded && collapsible;
  const cappedCount = showEverything || tiles.length <= EXPANDED_TILE_CAP ? tiles.length : EXPANDED_TILE_CAP;
  const shownCount = wrapped ? cappedCount : rowCount;
  const shown = tiles.slice(0, shownCount);
  const hiddenCount = tiles.length - shownCount;
  const setExpanded = useCallback(
    (next: boolean) => {
      if (expansionKey) chooseExpansion(expansionKey, next);
      if (!next) setShowEverything(false);
    },
    [expansionKey],
  );
  const onRowSize = useCallback((r: { w: number }) => setRowWidth(Math.floor(r.w)), []);

  if (part === "media") {
    if (tiles.length === 0) return null;
    // A phone shows a reply's media as the RN app does: one row of cards that scrolls sideways
    // under the bubble, never wrapped into a grid that pushes the conversation down.
    if (onPhone()) {
      return (
        <row w="full" minW={0} mt={6} gap={PHONE_TILE_GAP} scrollX shrink={false}>
          {tiles.slice(0, lead.length + PHONE_MEDIA_CAP).map((tile) => (
            <box key={tile.key} shrink={false}>
              {tile.node}
            </box>
          ))}
        </row>
      );
    }
    return (
      <col w="full" minW={0} mt={6}>
        <row w="full" minW={0} gap={TILE_GAP} wrap={wrapped} clip={wrapped ? undefined : 0} onSize={onRowSize}>
          {shown.map((tile) => (
            <box key={tile.key} shrink={false}>
              {tile.node}
            </box>
          ))}
          {!wrapped && hiddenCount > 0 ? (
            <ToggleTile expanded={false} text={`+${hiddenCount}`} label={t("app.chat.attachmentStrip.showMore", { count: hiddenCount })} onPress={() => setExpanded(true)} />
          ) : null}
          {wrapped && hiddenCount > 0 ? (
            <ToggleTile expanded={false} text={`+${hiddenCount}`} label={t("app.chat.attachmentStrip.showAll", { count: tiles.length })} onPress={() => setShowEverything(true)} />
          ) : null}
          {wrapped ? <ToggleTile expanded text={t("app.chat.attachmentStrip.showLess")} label={t("app.chat.attachmentStrip.showLess")} onPress={() => setExpanded(false)} /> : null}
        </row>
      </col>
    );
  }

  if (documents.length === 0 && overflowCount === 0) return null;
  return (
    <col w="full" minW={0} mt={10} gap={8}>
      <row wrap align="center" gap={6} minW={0}>
        {documents.map((card) => (
          <AttachmentPill key={card.id} card={card} driveOwner={driveOwner} />
        ))}
        {overflowCount > 0 ? (
          <text size={fontSize.xs} color={tokens.c.mutedForeground}>
            {`+${overflowCount} more`}
          </text>
        ) : null}
      </row>
    </col>
  );
});
