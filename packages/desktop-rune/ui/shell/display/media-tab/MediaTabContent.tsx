import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { MediaAsset } from "@stella/contracts/desktop/display-payload";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";
import type { DisplayTabKind } from "@/features/workspace-display/types";
import { showSibling, useViewerSiblings } from "@/shell/workspace-stage/viewer-siblings";
import { removeGeneratedMediaItem } from "@/shell/display/payload-to-tab-spec";
import type { MediaTabItem } from "@/shell/display/media-tab/media-item";
import { useDisplayFileBlobs } from "@/shared/hooks/use-display-file-data";
import { useLocalMediaFailure } from "@/shared/hooks/use-local-media-failure";
import { useMediaStream } from "@/shared/hooks/use-media-stream-url";
import { DisplayFileSourceContext } from "@/shared/hooks/display-file-source";
import { canSaveDriveFile, saveDriveFileAs } from "@/features/cloud/drive-save";
import { copyImageBlob } from "@/shell/media-clipboard";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { useT } from "@/shared/i18n";
import { revealInFolder, revealLabel } from "@/shared/lib/reveal-in-folder";
import { ViewerItemContext, useRegisterViewerActions } from "@/shell/workspace-stage/viewer-item-context";
import { Button, EmptyState, useRetainedSurfaceActive } from "../../../kit";
import { look, useTokens, fontSize, radius } from "../../../theme";
import { FileAudioControls } from "./FileAudio";
import { LargeImageView, useLargeImage } from "./LargeImageView";
import { VideoPlayer } from "./MediaControls";
import { ObjectFrameContext, useReportObjectSize } from "@/shell/workspace-stage/object-size";

const filenameOf = (filePath: string): string => filePath.split(/[\\/]/).pop() ?? filePath;

const mediaKindOf = (item: MediaTabItem): DisplayTabKind => {
  switch (item.asset.kind) {
    case "image":
    case "video":
    case "audio":
      return item.asset.kind;
    default:
      return "media";
  }
};

const LONG_PROMPT_CHARS = 100;

function HeroPrompt({ text }: { text: string }) {
  const t = useTokens();
  const [expanded, setExpanded] = useState(false);
  const long = text.length > LONG_PROMPT_CHARS;
  return (
    <text
      {...look(fontSize.xs, 400)}
      color={t.c.textWeak}
      textAlign="center"
      maxLines={expanded ? undefined : 2}
      truncate={expanded ? undefined : true}
      title={long && !expanded ? text : undefined}
      onPress={long ? () => setExpanded((open) => !open) : undefined}
    >
      {text}
    </text>
  );
}

const IMAGE_ZOOM = 2;
const RASTER_BUCKET_PT = 128;
const INITIAL_RASTER_PT = 768;
const PRESS_SLOP = 4;

type Point = { x: number; y: number };
const ORIGIN: Point = { x: 0, y: 0 };

function useImageZoom(resetKey: string) {
  const [zoomed, setZoomed] = useState(false);
  const [frameBucket, setFrameBucket] = useState(INITIAL_RASTER_PT);
  const [pan, setPan] = useState<Point>(ORIGIN);
  const [panning, setPanning] = useState(false);
  const frame = useRef({ w: 0, h: 0 });
  const shown = useRef({ w: 0, h: 0 });
  const pressAt = useRef<Point | null>(null);
  const panFrom = useRef<Point>(ORIGIN);
  const panNow = useRef<Point>(ORIGIN);

  useEffect(() => {
    setZoomed(false);
    setPan(ORIGIN);
    setPanning(false);
    panNow.current = ORIGIN;
  }, [resetKey]);

  const clamp = (p: Point): Point => {
    const maxX = Math.max(0, (shown.current.w * IMAGE_ZOOM - frame.current.w) / 2);
    const maxY = Math.max(0, (shown.current.h * IMAGE_ZOOM - frame.current.h) / 2);
    return { x: Math.max(-maxX, Math.min(maxX, p.x)), y: Math.max(-maxY, Math.min(maxY, p.y)) };
  };
  const moveTo = (p: Point) => {
    panNow.current = p;
    setPan(p);
  };

  const toggle = () => {
    if (zoomed) {
      setZoomed(false);
      moveTo(ORIGIN);
      return;
    }
    const at = pressAt.current;
    pressAt.current = null;
    const { w, h } = frame.current;
    moveTo(at ? clamp({ x: (w / 2 - at.x) * (IMAGE_ZOOM - 1), y: (h / 2 - at.y) * (IMAGE_ZOOM - 1) }) : ORIGIN);
    setZoomed(true);
  };

  const drag = (d: { phase: "start" | "move" | "end"; dx: number; dy: number; x: number; y: number }): boolean => {
    const moved = Math.abs(d.dx) > PRESS_SLOP || Math.abs(d.dy) > PRESS_SLOP;
    if (d.phase === "start") {
      pressAt.current = { x: d.x, y: d.y };
      panFrom.current = panNow.current;
      return false;
    }
    if (zoomed && moved) {
      if (!panning) setPanning(true);
      moveTo(clamp({ x: panFrom.current.x + d.dx, y: panFrom.current.y + d.dy }));
    }
    if (d.phase === "end") {
      setPanning(false);
      if (moved) pressAt.current = null;
    }
    return moved;
  };

  return {
    zoomed,
    pan,
    panning,
    toggle,
    drag,
    rasterPt: frameBucket * (zoomed ? IMAGE_ZOOM : 1),
    onFrameSize: (s: { w: number; h: number }) => {
      frame.current = s;
      if (s.w > 0 && s.h > 0) setFrameBucket(Math.ceil(Math.max(s.w, s.h) / RASTER_BUCKET_PT) * RASTER_BUCKET_PT);
    },
    onImageSize: (s: { w: number; h: number }) => (shown.current = s),
  };
}

function ImageView({ filePaths, prompt, onSwipe }: { filePaths: string[]; prompt?: string; onSwipe: (direction: "next" | "previous") => void }) {
  const t = useT();
  const tk = useTokens();
  const { files, error, missing, missingMessages } = useDisplayFileBlobs(filePaths, t("shell.display.media.desktopRequired"));
  const active = files[0];
  const path = filePaths[0] ?? "";
  const large = useLargeImage(active);
  const zoom = useImageZoom(path);
  const report = useReportObjectSize();
  const framed = useContext(ObjectFrameContext);
  useEffect(() => {
    if (large) report(large.width, large.height);
  }, [large, report]);
  return (
    <col grow={1} minH={0} w="full" align="center">
      {active && large ? (
        <LargeImageView file={active} image={large} label={prompt ?? filenameOf(path)} />
      ) : active ? (
        <box
          id={`media-image-${path}`}
          role="img"
          label={prompt ?? filenameOf(path)}
          title={t("shell.display.media.zoom")}
          grow={1}
          minH={0}
          w="full"
          clip={framed ? 0 : radius.sm}
          center
          cursor={zoom.zoomed ? (zoom.panning ? "grabbing" : "grab") : "zoomIn"}
          onSize={zoom.onFrameSize}
          onPress={zoom.toggle}
          onDrag={(d) => {
            const zoomed = zoom.zoomed;
            if (!zoom.drag(d) || zoomed || d.phase !== "end" || Math.abs(d.dx) < 80 || Math.abs(d.dx) < Math.abs(d.dy)) return;
            onSwipe(d.dx < 0 ? "next" : "previous");
          }}
        >
          <image
            key={active.url}
            src={active.url}
            fit="contain"
            maxRasterPt={zoom.rasterPt}
            maxW="full"
            maxH="full"
            selfAlign="center"
            radius={framed ? 0 : radius.sm}
            onLoad={(e) => report(e.w, e.h)}
            onSize={zoom.onImageSize}
            scale={zoom.zoomed ? IMAGE_ZOOM : 1}
            x={zoom.pan.x}
            y={zoom.pan.y}
            motion={{ dur: 0.22 }}
            instant={zoom.panning}
          />
        </box>
      ) : missing[0] ? (
        <EmptyState motif="unavailable" title={t("shell.display.media.imageUnavailable")} body={missingMessages[0] ?? t("shell.display.media.movedOrDeleted", { name: filenameOf(path) })} />
      ) : error ? (
        <EmptyState motif="preview" title={t("shell.display.preview.failedTitle")} body={error} />
      ) : (
        <text {...look(fontSize.sm, 400)} color={tk.c.textWeak}>
          {t("common.loading")}
        </text>
      )}
    </col>
  );
}

function usePauseWhenHidden(id: string) {
  const active = useRetainedSurfaceActive();
  useEffect(() => {
    if (!active) void stella.engine.media.pause(id).catch(() => {});
  }, [active, id]);
}

function usePlaybackFailure(url: string | null) {
  const [failed, setFailed] = useState<{ url: string | null; message: string } | null>(null);
  const onError = useCallback((message: string) => setFailed({ url, message }), [url]);
  return [failed?.url === url ? failed.message : null, onError] as const;
}

function VideoView({ filePath }: { filePath: string }) {
  const t = useT();
  const { url, failure: loadFailure } = useMediaStream(filePath, "video");
  const [playFailure, onError] = usePlaybackFailure(url);
  const failure = loadFailure ?? playFailure;
  const id = `media-video-${filePath}`;
  usePauseWhenHidden(id);
  const remote = url && !url.startsWith("stella-media:") ? url : null;
  const source = useContext(DisplayFileSourceContext);
  const drivePath = source?.drivePath ?? null;
  const copyAs = window.desktop?.system?.saveFileAs;
  const saveAs = drivePath
    ? canSaveDriveFile()
      ? () => void saveDriveFileAs(drivePath, source?.driveOwner, filenameOf(filePath)).catch(() => undefined)
      : undefined
    : copyAs
      ? () => void copyAs(filePath, filenameOf(filePath))
      : undefined;
  // A WebM or Matroska file the video player can't open (AVFoundation reads no WebM) is most often a recording,
  // a browser's voice note: it plays as one, through the audio player's own decoding.
  if (failure && /\.(webm|mkv)$/i.test(filePath)) return <AudioView filePath={filePath} />;
  return (
    <col grow={1} minH={0} w="full">
      {failure ? (
        <EmptyState motif="unavailable" title={t("shell.display.media.videoUnavailable")} body={failure} />
      ) : (
        <VideoPlayer
          id={id}
          src={remote ?? filePath}
          onFullSize={() => fileViewer.expand()}
          onMore={saveAs}
          onError={onError}
        />
      )}
    </col>
  );
}

function AudioView({ filePath }: { filePath: string }) {
  const t = useT();
  const source = useContext(DisplayFileSourceContext);
  const active = useRetainedSurfaceActive();
  const { failure, onError } = useLocalMediaFailure(filePath, "audio file");
  // The gallery arrows occupy the outer 58 points at the player’s midline.
  return (
    <col w="full" py={4} px={54}>
      {failure ? (
        <EmptyState motif="unavailable" size="compact" title={t("shell.display.media.audioUnavailable")} body={failure} />
      ) : active ? (
        <FileAudioControls path={filePath} owner={source?.driveOwner} onError={onError} />
      ) : null}
    </col>
  );
}

function DownloadView({ filePath, label, variant }: { filePath: string; label: string; variant: "model3d" | "download" }) {
  const tk = useTokens();
  const onComputer = !useContext(DisplayFileSourceContext)?.drivePath;
  return (
    <row gap={12} py={14} px={4} align="center">
      <box w={48} h={48} radius={radius.xl} center fill={tk.c.surfaceBase} border={tk.c.borderWeak}>
        <text {...look(fontSize["2xl"], 500)} color={tk.c.textWeak}>
          {variant === "model3d" ? "◆" : "↓"}
        </text>
      </box>
      <col gap={6} minW={0} shrink>
        {label !== filenameOf(filePath) ? (
          <text {...look(fontSize.md, 600)} color={tk.c.textStrong}>
            {label}
          </text>
        ) : null}
        {onComputer ? (
          <row>
            <Button size="sm" variant="secondary" onPress={() => revealInFolder(filePath)}>
              {revealLabel()}
            </Button>
          </row>
        ) : null}
      </col>
    </row>
  );
}

function TextView({ text }: { text: string }) {
  const tk = useTokens();
  return (
    <col grow={1} minH={0} w="full" scrollY py={14} px={4}>
      <text {...look(fontSize.base, 400, { lh: 1.55 })} color={tk.c.textBase} selectable>
        {text}
      </text>
    </col>
  );
}

function MediaPreview({ asset, prompt, onSwipe }: { asset: MediaAsset; prompt?: string; onSwipe: (direction: "next" | "previous") => void }) {
  const t = useT();
  switch (asset.kind) {
    case "image":
      return <ImageView filePaths={asset.filePaths} prompt={prompt} onSwipe={onSwipe} />;
    case "video":
      return <VideoView filePath={asset.filePath} />;
    case "audio":
      return <AudioView filePath={asset.filePath} />;
    case "model3d":
      return <DownloadView filePath={asset.filePath} label={asset.label ?? t("shell.display.media.model3d")} variant="model3d" />;
    case "download":
      return <DownloadView filePath={asset.filePath} label={asset.label} variant="download" />;
    case "text":
      return <TextView text={asset.text} />;
  }
}

const useViewerMediaActions = (item: MediaTabItem, onDelete: (() => void) | null) => {
  const t = useT();
  const imagePath = item.asset.kind === "image" ? (item.asset.filePaths[0] ?? null) : null;
  const { files } = useDisplayFileBlobs(imagePath ? [imagePath] : []);
  const blob = files[0]?.blob ?? null;
  const text = item.asset.kind === "text" ? item.asset.text : null;
  useRegisterViewerActions({
    ...(imagePath && blob
      ? { copyLabel: t("contextMenu.copyImage"), copy: () => copyImageBlob(blob) }
      : text !== null
        ? {
            copyLabel: t("shell.display.media.copyText"),
            copy: async () => {
              if (!(await copyTextToClipboard(text))) throw new Error(t("shell.display.media.couldntCopy"));
            },
          }
        : {}),
    ...(onDelete ? { remove: onDelete } : {}),
  });
};

export const MediaTabContent = ({ item }: { item: MediaTabItem }) => {
  const framed = useContext(ObjectFrameContext);
  const viewerItemId = useContext(ViewerItemContext);
  const navId = viewerItemId ?? item.id;
  const { items, index } = useViewerSiblings(navId, mediaKindOf(item));
  const neighbours = useMemo(() => (index === -1 ? { previous: null, next: null } : { previous: items[index - 1] ?? null, next: items[index + 1] ?? null }), [index, items]);
  const step = useCallback(
    (direction: "next" | "previous") => {
      const target = direction === "next" ? neighbours.next : neighbours.previous;
      if (target) showSibling(navId, target);
    },
    [navId, neighbours],
  );
  const remove = useCallback(() => {
    removeGeneratedMediaItem(item.id);
    displayTabs.closeTab(item.id);
    fileViewer.closeItem(item.id);
  }, [item.id]);
  const local = viewerItemId === item.id;
  useViewerMediaActions(item, local ? remove : null);

  return (
    <col id={`media-tab-${item.id}`} grow={1} minH={0} w="full">
      <col grow={1} minH={0} {...(framed ? {} : { pt: 4, pr: 10, pb: 8, pl: 10 })} align="center" justify="center">
        <MediaPreview asset={item.asset} prompt={item.prompt} onSwipe={step} />
      </col>
      {item.prompt ? (
        <col maxW={72 * 7} selfAlign="center" px={16} pb={8}>
          <HeroPrompt text={item.prompt} />
        </col>
      ) : null}
    </col>
  );
};
