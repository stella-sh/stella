import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { useFileAudio } from "./FileAudio";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { MediaAsset } from "@stella/contracts/desktop/display-payload";
import { chatAttachmentDisplayName } from "@stella/contracts/chat-attachments";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";
import type { DisplayTabKind } from "@/features/workspace-display/types";
import { showSibling, useViewerSiblings } from "@/shell/workspace-stage/viewer-siblings";
import { removeGeneratedMediaItem } from "@/shell/display/payload-to-tab-spec";
import type { MediaTabItem } from "@/shell/display/media-tab/media-item";
import { useDisplayFileBlobs } from "@/shared/hooks/use-display-file-data";
import { useMediaStream } from "@/shared/hooks/use-media-stream-url";
import { DisplayFileSourceContext } from "@/shared/hooks/display-file-source";
import { canSaveDriveFile, saveDriveFileAs } from "@/features/cloud/drive-save";
import { copyImageBlob } from "@/shell/media-clipboard";
import { copyTextToClipboard } from "@/shared/lib/clipboard";
import { useT } from "@/shared/i18n";
import { revealInFolder, revealLabel } from "@/shared/lib/reveal-in-folder";
import { ViewerItemContext, useRegisterViewerActions } from "@/shell/workspace-stage/viewer-item-context";
import { Button, EmptyState, Icon, Icons, PICTURE_MOTION, useImageZoom, withStroke, ZOOM_MAX, useRetainedSurfaceActive } from "../../../kit";
import { look, useTokens, fontSize, radius } from "../../../theme";
import { onPhone, useViewerInsets } from "../../phone";
import { AudioControls, AudioPlayer, AudioPlayerFace, VideoPlayer, VideoPlayFace } from "./MediaControls";
import { useViewerPager } from "../../workspace-stage/viewer-pager";
import { useDriveStripThumbnail, useStripThumbnail } from "../../workspace-stage/strip-thumbnails";
import { mediaDock, type DockClip } from "./media-dock";
import { usePhonePicture, useSwapUnderlay, type PhonePicture } from "./phone-picture";
import { LargeImageView, useLargeImage } from "./LargeImageView";
import { largeLayout, phoneOversize, PhoneLargeBlob, PhoneLargePicture } from "./PhoneLargePicture";

const NO_PATHS: string[] = [];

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

const RASTER_BUCKET_PT = 128;
// Covers the default floating frame before its first layout; resizing/expanding asks for more.
const INITIAL_RASTER_PT = 768;

const IMAGE_ZOOM = 2;
/** Pointer travel (points) past which a press on the image is a drag, not a click: the engine's click slop. */
const PRESS_SLOP = 4;

type Point = { x: number; y: number };
const ORIGIN: Point = { x: 0, y: 0 };

/**
 * Click to zoom the image to `IMAGE_ZOOM` around the point pressed, click again to fit; drag to pan while zoomed.
 * The pan is the image's offset from centre, kept to what keeps its edges outside the frame.
 */
function useClickZoom(resetKey: string) {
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

  /** Returns whether the gesture travelled far enough to be a drag. */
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
  const insets = useViewerInsets();
  const phoneViewer = onPhone();
  const path = filePaths[0] ?? "";
  // A Drive picture on the phone draws from its file on the phone; its bytes never come into JS.
  const picture = usePhonePicture(path);
  const { files, error, missing, missingMessages } = useDisplayFileBlobs(picture ? NO_PATHS : filePaths, "Media preview requires the Electron host runtime.");
  // The viewer shows one image per item; a set's images are separate items it steps through.
  const active = files[0];
  // Pictures longer than 8,192 px on a side, which the engine doesn't draw: shown in a page that scrolls.
  const oversize = phoneOversize(picture?.src);
  const large = useLargeImage(active);
  const stageTop = phoneViewer ? insets.safeTop + 6 : 0;
  // A page (the long picture's) stays clear of the filmstrip when it opens, as the viewer's other pages do: the strip isn't cut out of it.
  const paged = Boolean((picture?.src && oversize) || (!picture && active && large));
  const stageBottom = phoneViewer ? (paged ? insets.bottom : insets.mediaBottom) : 0;
  return (
    <col grow={1} minH={0} w="full" align="center" pt={stageTop} pb={stageBottom} layout={phoneViewer ? 0.24 : undefined}>
      {picture?.src && oversize ? (
        <PhoneLargePicture src={picture.src} size={oversize} label={prompt ?? filenameOf(path)} under={picture.drawn} />
      ) : picture ? (
        <PhoneImageFrame url={picture.src ?? ""} mimeType="" path={path} label={prompt ?? filenameOf(path)} onSwipe={onSwipe} picture={picture} />
      ) : active && large ? (
        phoneViewer ? (
          <PhoneLargeBlob file={active} image={large} label={prompt ?? filenameOf(path)} loading={<ImageArriving />} />
        ) : (
          <LargeImageView file={active} image={large} label={prompt ?? filenameOf(path)} />
        )
      ) : active ? (
        phoneViewer ? (
          <PhoneImageFrame url={active.url} mimeType={active.mimeType} path={path} label={prompt ?? filenameOf(path)} onSwipe={onSwipe} />
        ) : (
          <DesktopImageFrame url={active.url} path={path} label={prompt ?? filenameOf(path)} onSwipe={onSwipe} />
        )
      ) : missing[0] ? (
        <EmptyState motif="unavailable" title={t("shell.display.media.imageUnavailable")} body={missingMessages[0] ?? t("shell.display.media.movedOrDeleted", { name: filenameOf(path) })} />
      ) : error ? (
        <EmptyState motif="preview" title={t("shell.display.preview.failedTitle")} body={error} />
      ) : phoneViewer ? (
        <ImageArriving />
      ) : (
        <text {...look(fontSize.sm, 400)} color={tk.c.textWeak}>
          {t("common.loading")}
        </text>
      )}
    </col>
  );
}

/** The phone viewer's picture while its bytes are on the way: a spinner in the middle of the stage, never an empty screen. */
function ImageArriving() {
  const t = useT();
  const tk = useTokens();
  return (
    <col grow={1} w="full" center gap={10} role="status" label={t("common.loading")}>
      <Icon icon={withStroke(Icons.stella.LoaderCircle, 2)} size={22} color={tk.c.textWeak} spin={0.8} />
      <text {...look(fontSize.base, 450)} color={tk.c.textWeak}>
        {t("common.loading")}
      </text>
    </col>
  );
}

/** Formats whose size the host reads from the header: no size means the bytes aren't a picture of that kind. */
const SIZED_IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)$/iu;

/**
 * Where the phone viewer's picture is: its bytes on the way to the engine, there, or not to be had.
 * The `<image>` that draws it mounts only once they are there: one laid out before they arrive is
 * never asked to decode on binaries up to 1.1.2 (its layout doesn't change when they land), so it
 * stayed an empty black stage.
 */
type Arrival = { url: string; attempt: number; state: "arriving" | "here" | "failed" | "unreadable" };

/**
 * Pictures whose bytes the engine already holds (shown here before, or brought over by the pager's
 * preview of the page beside): their frame draws the picture from its first frame instead of a
 * moment of the loading spinner, so a page swiped in lands on what was already sliding in.
 */
const arrivedImages = new Set<string>();
const MAX_ARRIVED = 64;
const noteArrived = (url: string) => {
  arrivedImages.delete(url);
  arrivedImages.add(url);
  if (arrivedImages.size > MAX_ARRIVED) arrivedImages.delete(arrivedImages.values().next().value!);
};
const arrivalOf = (url: string): Arrival => ({ url, attempt: 0, state: arrivedImages.has(url) ? "here" : "arriving" });
/** A file-drawn picture's state: drawn as soon as there is a file to draw (the picture, or a copy of it while it comes). */
const pictureArrival = (picture: PhonePicture): Arrival => ({ url: picture.src ?? "", attempt: 0, state: picture.src ? "here" : picture.state === "here" ? "arriving" : picture.state });
const FILL = { left: 0, top: 0, right: 0, bottom: 0 } as const;

/** The desktop's picture (master): click to zoom around the point, click again to fit, drag to pan. */
function DesktopImageFrame({ url, path, label, onSwipe }: { url: string; path: string; label: string; onSwipe: (direction: "next" | "previous") => void }) {
  const t = useT();
  const zoom = useClickZoom(path);
  return (
    <box
      id={`media-image-${path}`}
      role="img"
      label={label}
      title={t("shell.display.media.zoom")}
      grow={1}
      minH={0}
      w="full"
      clip={6}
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
        key={url}
        src={url}
        fit="contain"
        maxRasterPt={zoom.rasterPt}
        maxW="full"
        maxH="full"
        selfAlign="center"
        radius={radius.sm}
        onSize={zoom.onImageSize}
        scale={zoom.zoomed ? IMAGE_ZOOM : 1}
        x={zoom.pan.x}
        y={zoom.pan.y}
        motion={{ dur: 0.22 }}
        instant={zoom.panning}
      />
    </box>
  );
}

/** The phone's picture: pinch and double-tap zoom (kit `useImageZoom`), edge to edge. */
function PhoneImageFrame({ url, mimeType, path, label, onSwipe, picture }: { url: string; mimeType: string; path: string; label: string; onSwipe: (direction: "next" | "previous") => void; picture?: PhonePicture | null }) {
  const t = useT();
  const zoom = useImageZoom(path);
  const pager = useViewerPager();
  const [arrival, setArrival] = useState<Arrival>(() => arrivalOf(url));
  const shown: Arrival = picture ? pictureArrival(picture) : arrival.url === url ? arrival : arrivalOf(url);
  // A picture drawn from a file: what it replaced a moment ago stays under it until it has decoded.
  const under = useSwapUnderlay(picture ? picture.src : null, picture && picture.drawn !== picture.src ? picture.drawn : null);
  const onBytes = useCallback(
    (e: { w: number; h: number }) =>
      setArrival((was) => {
        const attempt = was.url === url ? was.attempt : 0;
        // A PNG, JPEG, GIF or WebP whose header gives no size isn't one the engine can draw either.
        const unreadable = !(e.w > 0 && e.h > 0) && SIZED_IMAGE_TYPES.test(mimeType);
        if (!unreadable) noteArrived(url);
        return { url, attempt, state: unreadable ? "unreadable" : "here" };
      }),
    [mimeType, url],
  );
  const onFailed = useCallback(() => setArrival((was) => ({ url, attempt: was.url === url ? was.attempt : 0, state: "failed" })), [url]);
  const retry = useCallback(() => setArrival((was) => ({ url, attempt: (was.url === url ? was.attempt : 0) + 1, state: "arriving" })), [url]);
  const zoomed = zoom.zoomed;
  const handleDoublePress = useCallback((at: { x: number; y: number }) => zoom.toggle(at), [zoom]);
  return (
    <box
      id={`media-image-${path}`}
      role="img"
      label={label}
      title={t("shell.display.media.zoom")}
      grow={1}
      minH={0}
      w="full"
      clip={0}
      center
      cursor={zoomed ? "grab" : "default"}
      onSize={zoom.onFrame}
      onDoublePress={handleDoublePress}
      onMagnify={(m) => {
        if (m.phase === "start") pager?.cancel();
        zoom.onMagnify(m);
      }}
      onDrag={(d) => {
        const took = zoom.onDrag(d);
        if (pager) {
          // At its fit the picture rides the pager from the first point the finger moves; zoomed
          // in, it pans until its edge meets the frame's, and the drag on past the edge pages.
          pager.drag(took ? { ...d, dx: zoom.overflowX(), dy: 0 } : d);
          return;
        }
        if (took || d.phase !== "end" || Math.abs(d.dx) < 80 || Math.abs(d.dx) < Math.abs(d.dy)) return;
        onSwipe(d.dx < 0 ? "next" : "previous");
      }}
    >
      {/* Brings the bytes over without drawing them, and keeps holding them while the picture
          shows, so the picture always mounts with its bytes already in. */}
      {!picture && (shown.state === "arriving" || shown.state === "here") ? (
        <image key={`${url}#${shown.attempt}`} src={url} w={0} h={0} onLoad={onBytes} onError={onFailed} />
      ) : null}
      {shown.state === "arriving" ? (
        <ImageArriving />
      ) : shown.state === "failed" ? (
        <EmptyState
          motif="unavailable"
          title={t("shell.display.media.imageUnavailable")}
          body={t("shell.display.preview.failedBody")}
          action={{ label: t("common.tryAgain"), onClick: picture ? picture.retry : retry }}
        />
      ) : shown.state === "unreadable" ? (
        // The bytes arrived but aren't a picture the engine can read; fetching them again won't help.
        <EmptyState motif="unavailable" title={t("shell.display.media.imageUnavailable")} />
      ) : (
      // Keep both the placeholder and the actual picture fitted inside the inverse-scaled wrapper.
      <box ref={zoom.wrap} w="full" h="full" center>
        {under ? <image src={under} scale={ZOOM_MAX} fit="contain" absolute={FILL} w="full" h="full" radius={0} /> : null}
        <image
          // A file-drawn picture keeps its node as its file changes (a copy, then the picture).
          key={picture ? path : url}
          scale={ZOOM_MAX}
          warmImage
          src={shown.url}
          fit="contain"
          w="full"
          h="full"
          maxW="full"
          maxH="full"
          selfAlign="center"
          radius={0}
          onSize={zoom.onImage}
          motion={PICTURE_MOTION}
        />
      </box>
      )}
    </box>
  );
}


/**
 * A video or audio whose surface is hidden stops playing, as the viewer pauses its media when it isn't shown.
 * On the phone, one still playing as the viewer closes docks into the mini player instead and plays on
 * (media-dock.ts); paging to another file still pauses it.
 */
function usePauseWhenHidden(id: string, kind: DockClip["kind"], filePath: string) {
  const active = useRetainedSurfaceActive();
  const fileId = useContext(ViewerItemContext);
  const source = useContext(DisplayFileSourceContext);
  const clip = useMemo<DockClip | null>(
    () => (onPhone() && fileId ? { id, kind, fileId, filePath, title: clipTitleOf(filePath), source: null } : null),
    [id, kind, fileId, filePath],
  );
  if (clip) clip.source = source;
  useEffect(() => (clip ? mediaDock.register(clip) : undefined), [clip]);
  useEffect(() => {
    if (clip) {
      if (active) mediaDock.shown(clip);
      else mediaDock.hidden(clip);
      return;
    }
    if (!active) void stella.engine.media.pause(id).catch(() => {});
  }, [active, clip, id]);
}

/**
 * The `<audio>`/`<video>` element's id. On the phone it is the viewer item's (which names whose
 * file it is: a Drive's and a paired computer's `/clip.mp4` are two clips that can both be warm),
 * so the mini player, the media host and Picture in Picture each reach the right one.
 */
function useMediaElementId(kind: DockClip["kind"], filePath: string): string {
  const fileId = useContext(ViewerItemContext);
  return onPhone() && fileId ? `media-${kind}-${fileId}` : `media-${kind}-${filePath}`;
}

/** Why the engine couldn't play `url`, kept until the clip changes. */
function usePlaybackFailure(url: string | null) {
  const [failed, setFailed] = useState<{ url: string | null; message: string } | null>(null);
  const onError = useCallback((message: string) => setFailed({ url, message }), [url]);
  return [failed?.url === url ? failed.message : null, onError] as const;
}

/**
 * The engine's answer when this device's build has no video player (Android and iOS both have one; kept for a build that doesn't).
 * Once a clip gets it, every video in this run is known to end there: the viewer shows it at once
 * and a video paging in previews as that, not as a poster and play button that turn into it.
 */
const NO_VIDEO_PLAYER = "video playback isn't supported on this platform yet";
let noVideoPlayer: string | null = null;

function VideoView({ filePath }: { filePath: string }) {
  const t = useT();
  const insets = useViewerInsets();
  const phoneViewer = onPhone();
  const { url, failure: loadFailure } = useMediaStream(filePath, "video");
  const [playFailure, onPlayError] = usePlaybackFailure(url);
  const onError = useCallback((message: string) => {
    if (message === NO_VIDEO_PLAYER) noVideoPlayer = message;
    onPlayError(message);
  }, [onPlayError]);
  const failure = noVideoPlayer ?? loadFailure ?? playFailure;
  const id = useMediaElementId("video", filePath);
  usePauseWhenHidden(id, "video", filePath);
  const remote = url && !url.startsWith("stella-media:") ? url : null;
  // A Drive video (opened through CloudFileSource) is saved from the Drive; a computer's is copied.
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
  const stageTop = phoneViewer ? insets.safeTop + 6 : 0;
  const stageBottom = phoneViewer ? insets.mediaBottom : 0;
  return (
    <col grow={1} minH={0} w="full" gap={phoneViewer ? 0 : 10} pt={stageTop} pb={stageBottom} layout={phoneViewer ? 0.24 : undefined}>
      {failure ? (
        <EmptyState motif="unavailable" title={t("shell.display.media.videoUnavailable")} body={failure} />
      ) : (
        <VideoPlayer
          id={id}
          src={remote ?? filePath}
          frame={phoneViewer ? { grow: 1, minH: 0, w: "full" } : undefined}
          onFullSize={() => fileViewer.expand()}
          onMore={saveAs}
          onError={onError}
          // On the phone the poster holds the frame until the clip loads: a video paged in or opened
          // never shows as an empty stage under its play button.
          underlay={phoneViewer ? <VideoPoster filePath={filePath} /> : undefined}
          nowPlaying={{ title: clipTitleOf(filePath) }}
        />
      )}
    </col>
  );
}

/** What the system's media controls (and the phone's mini player) show for a clip: its name as the person gave it (a chat upload's stored name drops its hash prefix), without the extension. */
const clipTitleOf = (filePath: string): string => {
  const name = chatAttachmentDisplayName(filePath.replace(/\\/gu, "/"));
  return name.replace(/\.[^.]+$/u, "") || name;
};

function AudioView({ filePath }: { filePath: string }) {
  const source = useContext(DisplayFileSourceContext);
  return source?.drivePath ? (
    <DriveAudioView filePath={filePath} path={driveLinkTarget(source.drivePath)} owner={source.driveOwner} />
  ) : <LocalAudioView filePath={filePath} />;
}

function DriveAudioView({ filePath, path, owner }: { filePath: string; path: string; owner?: string }) {
  const t = useT();
  const { controls, failed, toggle, playing } = useFileAudio(path, owner, true);
  return (
    <col w="full" py={4} px={2}>
      {failed ? (
        <EmptyState motif="unavailable" size="compact" title={t("shell.display.media.audioUnavailable")} body={t("shell.display.media.couldntPlay", { name: filenameOf(filePath) })} />
      ) : controls ? (
        <DockedAudio filePath={filePath} controls={controls} toggle={toggle} playing={playing} />
      ) : <AudioPlayerFace />}
    </col>
  );
}

function DockedAudio({ filePath, controls, toggle, playing }: {
  filePath: string;
  controls: NonNullable<ReturnType<typeof useFileAudio>["controls"]>;
  toggle: () => void;
  playing: boolean;
}) {
  usePauseWhenHidden(controls.id, "audio", filePath);
  return <AudioControls {...controls} press={toggle} playing={playing} />;
}

function LocalAudioView({ filePath }: { filePath: string }) {
  const t = useT();
  const { url, failure: loadFailure } = useMediaStream(filePath, "audio file");
  const [playFailure, onError] = usePlaybackFailure(url);
  const failure = loadFailure ?? playFailure;
  const id = useMediaElementId("audio", filePath);
  usePauseWhenHidden(id, "audio", filePath);
  const remote = url && !url.startsWith("stella-media:") ? url : null;
  return (
    <col w="full" py={4} px={2}>
      {failure ? (
        <EmptyState motif="unavailable" size="compact" title={t("shell.display.media.audioUnavailable")} body={failure} />
      ) : url ? (
        <AudioPlayer key={url} id={id} src={remote ?? filePath} onError={onError} nowPlaying={{ title: clipTitleOf(filePath) }} />
      ) : null}
    </col>
  );
}

/**
 * A file with no preview. The header names it and holds Download, Copy path and the rest; the body says what
 * it is, and a file on this computer can be shown in its folder. A Drive file's path isn't on this computer.
 */
function DownloadView({ filePath, label, variant }: { filePath: string; label: string; variant: "model3d" | "download" }) {
  const tk = useTokens();
  const onComputer = !useContext(DisplayFileSourceContext)?.drivePath;
  const t = useT();
  if (onPhone()) {
    return <EmptyState motif="unavailable" title={t("shell.display.preview.failedTitle")} body={chatAttachmentDisplayName(filePath)} />;
  }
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
  const insets = useViewerInsets();
  const phoneViewer = onPhone();
  return (
    <col grow={1} minH={0} w="full" scrollY pt={phoneViewer ? insets.top + 12 : 14} pb={phoneViewer ? insets.bottom + 20 : 14} px={phoneViewer ? 16 : 4}>
      <text {...look(fontSize.base, 400, { lh: 1.55 })} color={tk.c.textBase} selectable>
        {text}
      </text>
    </col>
  );
}

/**
 * A picture paging in: laid out as `ImageView` and `PhoneImageFrame` lay it out at its fit, drawn
 * as soon as its bytes are here (which also lets the real frame skip its loading spinner).
 */
function ImagePagePreview({ filePath }: { filePath: string }) {
  const insets = useViewerInsets();
  const picture = usePhonePicture(filePath);
  const { files } = useDisplayFileBlobs(picture ? NO_PATHS : [filePath], "Media preview requires the Electron host runtime.");
  const active = files[0];
  const url = active?.url ?? null;
  const under = useSwapUnderlay(picture ? picture.src : null);
  const [loaded, setLoaded] = useState<string | null>(() => (url && arrivedImages.has(url) ? url : null));
  const [frameBucket, setFrameBucket] = useState(INITIAL_RASTER_PT);
  const here = url !== null && (loaded === url || arrivedImages.has(url));
  // Too long for the engine to draw: its small copy where the page will show it, or the spinner.
  const oversize = phoneOversize(picture?.src);
  const [frame, setFrame] = useState({ w: 0, h: 0 });
  const copy = oversize && picture?.drawn && !phoneOversize(picture.drawn) ? picture.drawn : null;
  const at = oversize && frame.w > 0 && frame.h > 0 ? largeLayout(frame, oversize) : null;
  return (
    <col grow={1} minH={0} w="full" align="center" pt={insets.safeTop + 6} pb={insets.mediaBottom}>
      <box
        grow={1}
        minH={0}
        w="full"
        clip={0}
        center
        onSize={(s) => {
          if (s.w > 0 && s.h > 0) setFrameBucket(Math.ceil(Math.max(s.w, s.h) / RASTER_BUCKET_PT) * RASTER_BUCKET_PT);
          setFrame((was) => (was.w === s.w && was.h === s.h ? was : { w: s.w, h: s.h }));
        }}
      >
        {oversize ? (
          copy && at ? (
            <image src={copy} fit="stretch" absolute={{ left: at.x, top: at.y }} w={at.w} h={at.h} radius={0} />
          ) : (
            <ImageArriving />
          )
        ) : picture ? (
          picture.src ? (
            <>
              {under ? <image src={under} fit="contain" absolute={FILL} w="full" h="full" radius={0} /> : null}
              <image warmImage src={picture.src} fit="contain" w="full" h="full" maxW="full" maxH="full" selfAlign="center" radius={0} />
            </>
          ) : picture.state === "arriving" ? (
            <ImageArriving />
          ) : null
        ) : url ? (
          <image
            key={url}
            src={url}
            w={0}
            h={0}
            onLoad={(e: { w: number; h: number }) => {
              if (!(e.w > 0 && e.h > 0)) return;
              noteArrived(url);
              setLoaded(url);
            }}
          />
        ) : null}
        {url && here ? <image warmImage src={url} fit="contain" maxRasterPt={frameBucket} w="full" h="full" maxW="full" maxH="full" selfAlign="center" radius={0} /> : null}
      </box>
    </col>
  );
}

/** A video's poster frame (the Files tab's and filmstrip's thumbnail), fitted as the player fits the clip. */
export function VideoPoster({ filePath }: { filePath: string }) {
  const source = useContext(DisplayFileSourceContext);
  const drivePath = source?.drivePath ?? null;
  const local = useStripThumbnail("video", filePath, !drivePath);
  // A paired computer's video: its poster only from that computer, never the account's file at that path.
  const drive = useDriveStripThumbnail("video", drivePath ?? "", Boolean(drivePath), source?.driveOwner ?? null);
  const poster = drivePath ? drive : local;
  return poster ? <image warmImage src={poster} fit="contain" w="full" h="full" /> : null;
}

/** A video paging in: its poster where `VideoView` puts the picture, under the play button it shows when stopped. */
function VideoPagePreview({ filePath }: { filePath: string }) {
  const t = useT();
  const insets = useViewerInsets();
  // Asks for the stream's address now, so the player that takes over has it at once.
  useMediaStream(filePath, "video");
  return (
    <col grow={1} minH={0} w="full" pt={insets.safeTop + 6} pb={insets.mediaBottom}>
      {noVideoPlayer ? (
        <EmptyState motif="unavailable" title={t("shell.display.media.videoUnavailable")} body={noVideoPlayer} />
      ) : (
        <box grow={1} minH={0} w="full" center>
          <VideoPoster filePath={filePath} />
          <box absolute={{ left: 0, right: 0, top: 0, bottom: 40 }} center>
            <VideoPlayFace />
          </box>
        </box>
      )}
    </col>
  );
}

function AudioPagePreview({ filePath }: { filePath: string }) {
  useMediaStream(filePath, "audio file");
  return (
    <col w="full" py={4} px={2}>
      <AudioPlayerFace />
    </col>
  );
}

/**
 * What the phone viewer's pager shows of a media item beside the current one while a finger drags
 * it in: laid out as `MediaTabContent` lays out the item, with nothing to press, play or register.
 */
export function MediaPagePreview({ asset }: { asset: MediaAsset }) {
  const edgeToEdge = asset.kind === "image";
  return (
    <col grow={1} minH={0} w="full" inert>
      <col grow={1} minH={0} pt={edgeToEdge ? 0 : 4} pr={edgeToEdge ? 0 : 10} pb={edgeToEdge ? 0 : 8} pl={edgeToEdge ? 0 : 10} align="center" justify="center">
        {asset.kind === "image" ? (
          asset.filePaths[0] ? <ImagePagePreview filePath={asset.filePaths[0]} /> : null
        ) : asset.kind === "video" ? (
          <VideoPagePreview filePath={asset.filePath} />
        ) : asset.kind === "audio" ? (
          <AudioPagePreview filePath={asset.filePath} />
        ) : asset.kind === "text" ? (
          <TextView text={asset.text} />
        ) : (
          <DownloadView filePath={asset.filePath} label={asset.kind === "model3d" ? (asset.label ?? "3D model") : asset.label} variant={asset.kind} />
        )}
      </col>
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
  // A picture the phone draws from its file is read for Copy only when copied.
  const source = useContext(DisplayFileSourceContext);
  const picture = usePhonePicture(imagePath ?? "", false);
  const { files } = useDisplayFileBlobs(imagePath && !picture ? [imagePath] : NO_PATHS);
  const blob = files[0]?.blob ?? null;
  const text = item.asset.kind === "text" ? item.asset.text : null;
  useRegisterViewerActions({
    ...(imagePath && picture && source
      ? {
          copyLabel: "Copy image",
          copy: async () => {
            const read = await source.read(imagePath);
            await copyImageBlob(new Blob([read.bytes as Uint8Array<ArrayBuffer>], { type: read.mimeType || "image/jpeg" }));
          },
        }
      : imagePath && blob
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

/**
 * One generated or opened image, video, sound, model or text, drawn in the file viewer. The viewer's header names
 * the file and holds its actions (share, download, copy, delete in More, expand), so the body is only the media.
 */
export const MediaTabContent = ({ item }: { item: MediaTabItem }) => {
  // The viewer's own id steps through the strip: a Drive file's is `drive:<id>` (or `drive:<owner>:<id>`).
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
  // A Drive file opens as `drive:<id>` (or `drive:<owner>:<id>`) and isn't one of this computer's generated items:
  // Delete would do nothing there.
  const local = viewerItemId === item.id;
  useViewerMediaActions(item, local ? remove : null);

  const edgeToEdge = onPhone() && item.asset.kind === "image";
  return (
    <col id={`media-tab-${item.id}`} grow={1} minH={0} w="full">
      <col grow={1} minH={0} pt={edgeToEdge ? 0 : 4} pr={edgeToEdge ? 0 : 10} pb={edgeToEdge ? 0 : 8} pl={edgeToEdge ? 0 : 10} align="center" justify="center">
        <MediaPreview asset={item.asset} prompt={item.prompt} onSwipe={step} />
      </col>
      {item.prompt && !edgeToEdge ? (
        <col maxW={72 * 7} selfAlign="center" px={16} pb={8}>
          <HeroPrompt text={item.prompt} />
        </col>
      ) : null}
    </col>
  );
};
