import { memo } from "react";
import { EVIDENCE_TILE_WIDTH, type EvidenceCard } from "@stella/contracts/chat-evidence";
import { evidenceSourceKind, humanTitleFor } from "@stella/contracts/chat-evidence-naming";
import { cloudWorldDriveName, driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { isHtmlPagePath } from "@stella/contracts/page-preview";
import { cloudDriveEntry } from "@/features/workspace-display/derive-conversation-files";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { buildPayloadFromBarePath } from "@/features/chat/lib/derive-turn-resource";
import { displayPayloadForStellaFile } from "@/features/chat/lib/stella-file-links";
import { fileMenu } from "@/platform/context-menu";
import { contextMenu } from "../context-menu";
import { derive, fontSize, mixOklch, radius, useTokens, fixed } from "../../theme";
import { WaveformTile } from "./WaveformTile";

const DURATION_FILL = fixed.shade(0.55);
const DURATION_INK = fixed.light(0.92);

export const MEDIA_TILE_HEIGHT = 132;

const VISUAL_KINDS: ReadonlySet<EvidenceCard["kind"]> = new Set(["image", "stack", "video"]);

/** `driveOwner`: the paired computer's chat the source is in, whose own Drive has its Drive files. */
export const openEvidenceSource = (filePath: string, driveOwner?: string | null) => {
  const drivePath = driveLinkPath(filePath);
  if (drivePath) {
    const entry = cloudDriveEntry({ path: drivePath, name: cloudWorldDriveName(drivePath), sizeBytes: 0, contentType: "application/octet-stream" }, Date.now(), driveOwner);
    openDisplayPayloadTab({ ...entry.payload, cloudDrivePath: drivePath });
    return;
  }
  const payload = isHtmlPagePath(filePath) ? displayPayloadForStellaFile(filePath, Date.now()) : buildPayloadFromBarePath(filePath, Date.now());
  if (payload) openDisplayPayloadTab(payload);
};

const openCardSource = (card: EvidenceCard, driveOwner?: string | null) => {
  const target = card.sourcePaths[card.sourcePaths.length - 1];
  if (target) openEvidenceSource(target, driveOwner);
};

export const MediaTile = memo(function MediaTile({ card, driveOwner }: { card: EvidenceCard; driveOwner?: string | null }) {
  const tokens = useTokens();
  const look = derive(tokens, "media-tile", (k) => ({ hover: mixOklch(k.c.foreground, 6, "transparent") }));
  const peaks = card.kind === "audio" ? card.peaks : undefined;
  const width = EVIDENCE_TILE_WIDTH[card.kind];
  const page = card.kind === "page";
  return (
    <col
      w={width}
      gap={5}
      onContextMenu={contextMenu(
        async () => {
          const target = card.sourcePaths[card.sourcePaths.length - 1];
          if (!target) return null;
          const open = () => openCardSource(card, driveOwner);
          return await fileMenu(target, { open, image: card.kind === "image" || card.kind === "stack" })();
        },
        { claims: ["image"] },
      )}
    >
      <box h={MEDIA_TILE_HEIGHT} w="full" clip={radius.lg} radius={radius.lg} fill={page ? fixed.white : tokens.c.surfaceInset} hoverGroup>
        <box
          absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
          role="button"
          focusable
          label={`Open ${card.title}`}
          cursor="pointer"
          hoverFill={look.hover}
          focusRing={{ color: tokens.c.ring, width: 2, offset: -2 }}
          onPress={() => openCardSource(card, driveOwner)}
        >
          {!peaks && card.thumbnail ? (
            <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} hoverOpacity={[1, 0.9]} fill={fixed.black}>
              <image src={card.thumbnail} fit="cover" w="full" h="full" />
            </box>
          ) : null}
          {!peaks && card.kind === "video" && card.durationMs && card.subtitle ? (
            <box absolute={{ right: 6, bottom: 6 }} py={1} px={6} radius={radius.full} fill={DURATION_FILL} inert>
              <text size={fontSize["2xs"]} features="'tnum' 1" color={DURATION_INK}>
                {card.subtitle}
              </text>
            </box>
          ) : null}
        </box>
        {peaks ? <WaveformTile peaks={peaks} filePath={card.sourcePaths[0] ?? ""} durationLabel={card.subtitle} driveOwner={driveOwner} /> : null}
        <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius.lg} border={tokens.c.panelSurfaceBorder} inert />
      </box>
      {VISUAL_KINDS.has(card.kind) ? null : (
        <text size={fontSize.xs} lineHeight={fontSize.xs * 1.3} color={tokens.c.mutedForeground} title={card.sourcePaths.join(", ")} nowrap truncate>
          {card.title}
        </text>
      )}
    </col>
  );
});

/**
 * The place a Drive file's card takes while it is read (its link, size and still): the same size
 * as the card, so a reply lands with its row already laid out and each card fills its own place.
 */
export const PendingMediaTile = memo(function PendingMediaTile({ drivePath }: { drivePath: string }) {
  const tokens = useTokens();
  const kind = pendingCardKind(drivePath);
  return (
    <col w={EVIDENCE_TILE_WIDTH[kind]} gap={5} inert>
      <box h={MEDIA_TILE_HEIGHT} w="full" radius={radius.lg} fill={kind === "page" ? fixed.white : tokens.c.surfaceInset} border={tokens.c.panelSurfaceBorder} />
      {VISUAL_KINDS.has(kind) ? null : (
        <text size={fontSize.xs} lineHeight={fontSize.xs * 1.3} color={tokens.c.mutedForeground} nowrap truncate>
          {humanTitleFor(drivePath, kind === "audio" ? "audio" : "page")}
        </text>
      )}
    </col>
  );
});

export const pendingTileWidth = (drivePath: string): number => EVIDENCE_TILE_WIDTH[pendingCardKind(drivePath)];

const pendingCardKind = (drivePath: string): EvidenceCard["kind"] => {
  const kind = evidenceSourceKind(drivePath, false);
  return kind === "image" || kind === "video" || kind === "audio" ? kind : "page";
};
