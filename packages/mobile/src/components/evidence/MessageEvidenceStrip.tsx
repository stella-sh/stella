import { memo, useCallback, useMemo, useState, type ReactNode } from "react";
import { fileDisplayName } from "@stella/contracts/file-display-name";
import {
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Text } from "../Text";
import { Image } from "expo-image";
import type { EvidenceCard } from "@stella/contracts/chat-evidence";
import { Icon, type IconName } from "../Icon";
import { CONTENT_MAX_FONT_SCALE } from "../../lib/font-scale";
import {
  evidenceCardWidth,
  useChatEvidence,
  EVIDENCE_MEDIA_CARD_HEIGHT,
} from "../../lib/use-chat-evidence";
import type { StoredPhoneAccess } from "../../lib/phone-access";
import type { Colors } from "../../theme/colors";
import { fonts } from "../../theme/fonts";
import { fadeHex } from "../../theme/oklch";
import { WaveformCard } from "./WaveformCard";
import { SideScroller } from "../SideScroller";

const ROW_GAP = 8;
const MOUNT_MARGIN = 220;

const VISUAL_KINDS: ReadonlySet<EvidenceCard["kind"]> = new Set([
  "image",
  "stack",
  "video",
]);

const pillIcon = (card: EvidenceCard): IconName => {
  if (card.kind === "bundle") return "box";
  const label = (card.extensionLabel ?? "").toLowerCase();
  if (label.includes("font")) return "file";
  return "file-text";
};

const ImageThumb = memo(function ImageThumb({
  uri,
  width,
  height,
  label,
  page = false,
}: {
  uri: string;
  width: number;
  height: number;
  label: string;
  page?: boolean;
}) {
  return (
    <Image
      source={{ uri }}
      style={{ width, height, backgroundColor: page ? "#ffffff" : undefined }}
      contentFit="cover"
      contentPosition={page ? "top" : "center"}
      cachePolicy="memory-disk"
      accessibilityLabel={label}
      recyclingKey={uri}
      transition={120}
    />
  );
});

const VideoPoster = memo(function VideoPoster({
  uri,
  width,
  height,
  label,
  colors,
}: {
  uri: string;
  width: number;
  height: number;
  label: string;
  colors: Colors;
}) {
  return (
    <View style={{ width, height }}>
      <ImageThumb uri={uri} width={width} height={height} label={label} />
      <View style={[styles.playBadge, { backgroundColor: colors.overlay }]}>
        <Icon name="play" size={13} color="#ffffff" />
      </View>
    </View>
  );
});

/** A tile the row shows before its files' (a View the reply made), at a media card's height. */
export type LeadTile = { key: string; width: number; node: ReactNode };
const NO_LEAD: readonly LeadTile[] = [];

const PendingThumb = ({
  width,
  height,
  colors,
}: {
  width: number;
  height: number;
  colors: Colors;
}) => (
  <View
    style={[styles.pending, { width, height, backgroundColor: colors.surface }]}
  />
);

export const MessageEvidenceStrip = memo(function MessageEvidenceStrip({
  filePaths,
  conversationId,
  access,
  colors,
  onOpen,
  style,
  part,
  lead = NO_LEAD,
}: {
  filePaths: readonly string[];
  conversationId: string;
  access: StoredPhoneAccess | null;
  colors: Colors;
  onOpen?: (filePath: string, gallery?: readonly string[]) => void;
  style?: StyleProp<ViewStyle>;
  part?: "media" | "documents";
  /** Tiles that open the media row, ahead of its files: the reply's Views. */
  lead?: readonly LeadTile[];
}) {
  const { media, pills, overflowCount } = useChatEvidence({
    filePaths,
    conversationId,
    access,
  });
  const [range, setRange] = useState({ start: 0, end: MOUNT_MARGIN * 2 });

  const offsets = useMemo(() => {
    const spans: { start: number; end: number }[] = [];
    let cursor = lead.reduce((sum, tile) => sum + tile.width + ROW_GAP, 0);
    for (const card of media) {
      const width = evidenceCardWidth(card);
      spans.push({ start: cursor, end: cursor + width });
      cursor += width + ROW_GAP;
    }
    return spans;
  }, [media, lead]);

  const gallery = useMemo(
    () =>
      media
        .filter((card) => card.kind === "image")
        .map((card) => card.sourcePaths[0])
        .filter((filePath): filePath is string => Boolean(filePath)),
    [media],
  );

  const onScrollX = useCallback((x: number, viewportWidth: number) => {
    const start = x - MOUNT_MARGIN;
    const end = x + viewportWidth + MOUNT_MARGIN;
    setRange((current) =>
      Math.abs(current.start - start) < MOUNT_MARGIN / 2 &&
      Math.abs(current.end - end) < MOUNT_MARGIN / 2
        ? current
        : { start, end },
    );
  }, []);

  const [rowHeight, setRowHeight] = useState<number | null>(null);
  const onRowContentSize = useCallback((_width: number, height: number) => {
    if (height <= 0) return;
    const next = Math.ceil(height);
    setRowHeight((current) => (current === next ? current : next));
  }, []);

  const showMedia = part !== "documents" && (media.length > 0 || lead.length > 0);
  const showPills = part !== "media" && pills.length > 0;
  const showOverflow = part !== "media" && overflowCount > 0;
  if (!showMedia && !showPills && !showOverflow) return null;

  return (
    <View style={[styles.strip, style]}>
      {showMedia ? (
        <SideScroller
          style={rowHeight === null ? undefined : { height: rowHeight }}
          contentContainerStyle={styles.row}
          onContentSizeChange={onRowContentSize}
          onScrollX={onScrollX}
          scrollXStep={MOUNT_MARGIN / 4}
          accessibilityLabel="Attached media"
        >
          {lead.map((tile) => (
            <View key={tile.key} style={{ width: tile.width }}>
              {tile.node}
            </View>
          ))}
          {media.map((card, index) => {
            const width = evidenceCardWidth(card);
            const span = offsets[index];
            const mounted =
              !span || (span.end >= range.start && span.start <= range.end);
            const primary = card.sourcePaths[0] ?? "";
            const body = !mounted ? (
              <PendingThumb
                width={width}
                height={EVIDENCE_MEDIA_CARD_HEIGHT}
                colors={colors}
              />
            ) : card.kind === "audio" && card.peaks ? (
              <WaveformCard
                filePath={primary}
                conversationId={conversationId}
                access={access}
                peaks={card.peaks}
                durationMs={card.durationMs ?? 0}
                width={width}
                height={EVIDENCE_MEDIA_CARD_HEIGHT}
                colors={colors}
                label={card.title}
              />
            ) : card.kind === "video" && card.thumbnail ? (
              <VideoPoster
                uri={card.thumbnail}
                width={width}
                height={EVIDENCE_MEDIA_CARD_HEIGHT}
                label={card.title}
                colors={colors}
              />
            ) : card.thumbnail ? (
              <ImageThumb
                uri={card.thumbnail}
                width={width}
                height={EVIDENCE_MEDIA_CARD_HEIGHT}
                label={card.title}
                page={card.kind === "page"}
              />
            ) : (
              <PendingThumb
                width={width}
                height={EVIDENCE_MEDIA_CARD_HEIGHT}
                colors={colors}
              />
            );
            const framed =
              card.kind === "audio" || !onOpen || !primary ? (
                <View
                  style={[styles.frame, { borderColor: colors.borderWeak }]}
                >
                  {body}
                </View>
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open ${card.title}`}
                  onPress={() =>
                    onOpen(primary, card.kind === "image" ? gallery : undefined)
                  }
                  style={({ pressed }) => [
                    styles.frame,
                    {
                      borderColor: colors.borderWeak,
                      opacity: pressed ? 0.78 : 1,
                    },
                  ]}
                >
                  {body}
                </Pressable>
              );
            return (
              <View key={card.id} style={{ width }}>
                {framed}
                {VISUAL_KINDS.has(card.kind) ? null : (
                  <Text
                    style={[styles.cardTitle, { color: colors.textMuted }]}
                    numberOfLines={1}
                    maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
                  >
                    {card.title}
                  </Text>
                )}
              </View>
            );
          })}
        </SideScroller>
      ) : null}
      {showPills ? (
        <View style={[styles.pills, !showMedia && styles.pillsFirst]}>
          {pills.map((card) => {
            const primary = card.sourcePaths[0] ?? "";
            return (
              <DocumentPill
                key={card.id}
                icon={pillIcon(card)}
                title={primary ? fileDisplayName(primary) : card.title}
                accessibilityLabel={`Open ${card.title}`}
                colors={colors}
                onPress={onOpen && primary ? () => onOpen(primary) : undefined}
              />
            );
          })}
        </View>
      ) : null}
      {showOverflow ? (
        <Text
          style={[styles.overflow, { color: colors.textMuted }]}
          maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
        >
          {`+${overflowCount} more`}
        </Text>
      ) : null}
    </View>
  );
});

/** The pill a document gets under the message that made it. */
export function DocumentPill({
  icon,
  title,
  accessibilityLabel,
  colors,
  onPress,
}: {
  icon: IconName;
  title: string;
  accessibilityLabel: string;
  colors: Colors;
  onPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.pill,
        {
          backgroundColor: fadeHex(colors.assistantBubbleText, 0.12),
          opacity: pressed ? 0.78 : 1,
        },
      ]}
    >
      <Icon name={icon} size={14} color={fadeHex(colors.assistantBubbleText, 0.8)} />
      <Text
        style={[styles.pillTitle, { color: colors.assistantBubbleText }]}
        numberOfLines={1}
        maxFontSizeMultiplier={CONTENT_MAX_FONT_SCALE}
      >
        {title}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  cardTitle: {
    fontFamily: fonts.sans.regular,
    fontSize: 11,
    letterSpacing: -0.1,
    marginTop: 5,
  },
  frame: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  overflow: { fontFamily: fonts.sans.regular, fontSize: 11, marginTop: 6 },
  pending: { borderRadius: 14 },
  pill: {
    alignItems: "center",
    borderRadius: 999,
    flexDirection: "row",
    gap: 5,
    maxWidth: "100%",
    paddingHorizontal: 11,
    paddingVertical: 6,
  },
  pillTitle: { flexShrink: 1, fontFamily: fonts.sans.medium, fontSize: 14 },
  pills: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 },
  pillsFirst: { marginTop: 0 },
  playBadge: {
    alignItems: "center",
    borderRadius: 13,
    bottom: 8,
    height: 26,
    justifyContent: "center",
    left: 8,
    position: "absolute",
    width: 26,
  },
  row: { gap: ROW_GAP, paddingRight: 4 },
  strip: { alignSelf: "stretch", marginTop: 10 },
});
