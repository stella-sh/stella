import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  Share,
  StyleSheet,
  View,
} from "react-native";
import { Text } from "./Text";
import * as Clipboard from "expo-clipboard";
import { AudioPlayerView } from "./AudioPlayerView";
import { PosterCover, VideoPlayerView } from "./VideoPlayerView";
import {
  cachedEvidenceSourceUri,
  requestEvidencePreview,
} from "../lib/chat-evidence-previews";
import { File } from "expo-file-system";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { getRandomBytes } from "expo-crypto";
import {
  DOCUMENT_SIZE_MESSAGE,
  canvasBridgeScript,
  documentSizeScript,
  withCanvasPolicy,
} from "../lib/canvas-policy";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { readCanvasActionManifest, type CanvasActionEvent } from "@stella/contracts/canvas-actions";
import { useCanvasActionChannel, type CanvasActionOutcome, type CanvasIdentity } from "../lib/canvas-actions";
import { TopSheet } from "./TopSheet";
import { FileViewerFooter } from "./FileViewerPanel";
import { TopSheetDragHandle } from "./TopSheet";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  cachedViewerEntry,
  storeViewerEntry,
} from "../lib/artifact-viewer-cache";
import type { PopoverAction } from "./FloatingPopoverParts";
import {
  canvasShareFailureReason,
  canvasShareDocumentFor,
  useCanvasShareToggle,
} from "../lib/use-canvas-share-toggle";
import type { ChatArtifact } from "../types";
import type { StoredPhoneAccess } from "../lib/phone-access";
import {
  artifactFileName,
  artifactPrimaryFilePath,
  artifactTitle,
  viewedArtifact,
} from "../lib/mobile-artifacts";
import {
  assertReadableOnPairedComputer,
  bytesToDataUri,
  bytesToText,
  loadExistingOfficePreviewHtml,
  readLinkedArtifactFile,
} from "../lib/desktop-artifact-data";
import {
  downloadLinkedFile,
  isLinkedFileMissingError,
  linkedSourceDeviceId,
  linkedSourceIsFolder,
  listLinkedFolder,
  locateDeviceFile,
  renderLinkedOfficePreview,
  resolveLinkedFile,
  soleOnlineComputerAccess,
  subscribeLinkedFileProgress,
  type LinkedFileSource,
} from "../lib/linked-device-files";
import type {
  DeviceFolderEntry,
  DeviceFolderListing,
} from "@stella/contracts/device-file-reads";
import { DeviceFolderView, formatFileSize } from "./DeviceFolderView";
import { stellaFileChatArtifact } from "../lib/stella-file-links";
import { fetchWithinDeadline } from "../lib/cloud-request";
import { loadDriveHtml } from "../lib/drive-html";
import { MEET_STELLA_GUIDE_PATH, MEET_STELLA_GUIDE_TITLE } from "@stella/contracts/welcome-message";
import { MEET_STELLA_GUIDE_VIEW_PATH } from "@stella/contracts/meet-stella-guide-view";
import { useMeetStellaGuideSource } from "../views/meet-stella-source";
import { BuiltInViewBody } from "../views/ViewSurface";
import { transferBudgetMs } from "@stella/contracts/request-deadline";
import {
  embedRelativeHtmlAssets,
  rewriteRelativeMarkdownImages,
} from "@stella/contracts/html-relative-assets";
import {
  namedLocalCopy,
  publicFileLink,
  saveFileToDevice,
  shareLink,
  writeTextCopy,
} from "../lib/file-sheet-actions";
import { contentTypeFromName } from "@stella/contracts/attachment-content-type";
import {
  createArtifactMediaFile,
  writeArtifactMediaFile,
  type ArtifactMediaFile,
} from "../lib/artifact-media-file";
import {
  DOCUMENT_PAGE_BACKGROUND,
  prepareDocumentHtml,
} from "../lib/html-document-preview";
import type { Colors } from "../theme/colors";
import { useColors } from "../theme/theme-context";
import { fonts } from "../theme/fonts";
import {
  canvasDocumentLocation,
  resolveCanvasLink,
  type CanvasDocumentLocation,
  type CanvasLink,
} from "@stella/contracts/canvas-links";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { openWebLink } from "../lib/open-web-link";
import { requestOpenApp } from "../lib/workspace-app-links";
import {
  cloudDriveUrlExpiry,
  resolveCloudDriveFileUri,
} from "../lib/use-cloud-drive-file-uri";
import { notifyError, notifySuccess, tapLight } from "../lib/haptics";
import { useDriveFileRevision } from "../lib/drive-file-versions";
import {
  SwipeArea,
  ZoomableImageView,
  type SwipeDirection,
} from "./ZoomableImageView";

type ArtifactViewerProps = {
  artifact: ChatArtifact | null;
  access: StoredPhoneAccess | null;
  visible: boolean;
  onClose: () => void;
  bottomReserve?: number;
} & ArtifactSwipeProps &
  ArtifactDeviceProps;

type ArtifactDeviceProps = {
  deviceIdOf?: (artifact: ChatArtifact) => string | null;
};

type ArtifactSwipeProps = {
  siblings?: readonly ChatArtifact[];
  onNavigate?: (artifact: ChatArtifact) => void;
};

type ArtifactViewerContentProps = {
  artifact: ChatArtifact;
  access: StoredPhoneAccess | null;
  onClose: () => void;
} & ArtifactSwipeProps &
  ArtifactDeviceProps;

const isImageArtifact = (artifact: ChatArtifact): boolean =>
  artifact.payload.kind === "media" && artifact.payload.asset.kind === "image";

const imageNeighbours = (
  artifact: ChatArtifact | null,
  siblings: readonly ChatArtifact[] | undefined,
): { previous: ChatArtifact | null; next: ChatArtifact | null } => {
  if (!artifact || !siblings || !isImageArtifact(artifact)) {
    return { previous: null, next: null };
  }
  const images = siblings.filter(isImageArtifact);
  const index = images.findIndex((entry) => entry.id === artifact.id);
  if (index === -1) return { previous: null, next: null };
  return {
    previous: images[index - 1] ?? null,
    next: images[index + 1] ?? null,
  };
};

type LoadedArtifact =
  | { kind: "html"; html: string }
  | { kind: "canvas-html"; html: string }
  | { kind: "html-document"; html: string }
  | { kind: "url"; uri: string }
  | { kind: "markdown"; text: string }
  | { kind: "text"; text: string }
  | { kind: "image"; uri: string }
  | { kind: "pdf"; uri: string }
  | { kind: "audio"; uri: string }
  | { kind: "video"; uri: string; posterUri: string | null }
  | {
      kind: "folder";
      listing: DeviceFolderListing;
      deviceId: string | null;
      deviceName: string;
    };

const CANVAS_ASSET_MAX_BYTES = 16 * 1024 * 1024;
const MARKDOWN_IMAGES_MAX_BYTES = 32 * 1024 * 1024;
const VIEWER_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;

type FolderTrailEntry = { artifact: ChatArtifact; preferDeviceId: string | null };

const isDevicePath = (filePath: string): boolean =>
  !/^(?:file|https?|data|content):/i.test(filePath.trim());

const folderName = (filePath: string): string =>
  filePath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || filePath;

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const newDocumentToken = (): string =>
  Array.from(getRandomBytes(24), (byte) => byte.toString(16).padStart(2, "0")).join("");

type DocumentMessage = {
  type?: unknown;
  token?: unknown;
  href?: unknown;
  height?: unknown;
  width?: unknown;
};

const parseDocumentMessage = (data: string): DocumentMessage | null => {
  try {
    const parsed: unknown = JSON.parse(data);
    return parsed && typeof parsed === "object" ? (parsed as DocumentMessage) : null;
  } catch {
    return null;
  }
};

const documentHeightInPoints = (
  message: DocumentMessage,
  token: string,
  viewWidth: number,
): number | null => {
  if (
    message.type !== DOCUMENT_SIZE_MESSAGE ||
    message.token !== token ||
    typeof message.height !== "number" ||
    typeof message.width !== "number" ||
    message.width <= 0 ||
    viewWidth <= 0
  ) {
    return null;
  }
  const points = message.height * (viewWidth / message.width);
  return Number.isFinite(points) && points > 0 ? Math.ceil(points) : null;
};

function DocumentWebView({
  html,
  style,
  onContentHeight,
}: {
  html: string;
  style: object;
  onContentHeight?: (height: number) => void;
}) {
  const { token, source } = useMemo(
    () => ({ token: newDocumentToken(), source: { html } }),
    [html],
  );
  const sizeScript = useMemo(() => documentSizeScript(token), [token]);
  const viewWidthRef = useRef(0);
  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const message = parseDocumentMessage(event.nativeEvent.data);
      if (!message) return;
      const height = documentHeightInPoints(message, token, viewWidthRef.current);
      if (height !== null) onContentHeight?.(height);
    },
    [onContentHeight, token],
  );
  return (
    <WebView
      key={token}
      originWhitelist={["*"]}
      source={source}
      style={style}
      forceDarkOn={false}
      onLayout={(event) => {
        viewWidthRef.current = event.nativeEvent.layout.width;
      }}
      injectedJavaScriptBeforeContentLoaded={sizeScript}
      injectedJavaScript={sizeScript}
      onMessage={handleMessage}
    />
  );
}

const scrollToFragmentScript = (fragment: string) => `(() => {
  const fragment = ${JSON.stringify(fragment)};
  if (!fragment) { window.scrollTo({ top: 0, behavior: "auto" }); return; }
  const target = document.getElementById(fragment) ||
    document.querySelector('[name="' + CSS.escape(fragment) + '"]');
  if (target) target.scrollIntoView();
})();
true;`;

function CanvasDocumentWebView({
  html,
  style,
  location,
  identity,
  onOpenLink,
  onContentHeight,
  onAction,
}: {
  html: string;
  style: object;
  identity: CanvasIdentity;
  onAction?: (event: CanvasActionEvent) => Promise<CanvasActionOutcome>;
  location: CanvasDocumentLocation | null;
  onOpenLink: (link: CanvasLink) => void;
  onContentHeight?: (height: number) => void;
}) {
  const webViewRef = useRef<WebView>(null);
  const { token, source } = useMemo(
    () => ({
      token: newDocumentToken(),
      source: { html: withCanvasPolicy(html) },
    }),
    [html],
  );
  const actions = useMemo(() => readCanvasActionManifest(html), [html]);
  const { receiverKey, handleMessage: handleActionMessage, onLoaded } = useCanvasActionChannel({ webViewRef, token, actions, identity, onAction });
  const bridgeScript = useMemo(
    () => canvasBridgeScript(token, receiverKey),
    [token, receiverKey],
  );
  const loadedTokenRef = useRef<string | null>(null);
  const viewWidthRef = useRef(0);

  const handleMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const message = parseDocumentMessage(event.nativeEvent.data);
      if (!message) return;
      if (handleActionMessage(message as Record<string, unknown>)) return;
      const height = documentHeightInPoints(message, token, viewWidthRef.current);
      if (height !== null) {
        onContentHeight?.(height);
        return;
      }
      if (
        message.type !== "stella:canvas-navigate" ||
        message.token !== token ||
        typeof message.href !== "string"
      ) {
        return;
      }
      const link = resolveCanvasLink(message.href, location);
      if (link.kind === "fragment") {
        webViewRef.current?.injectJavaScript(scrollToFragmentScript(link.fragment));
        return;
      }
      if (link.kind !== "blocked") onOpenLink(link);
    },
    [handleActionMessage, location, onContentHeight, onOpenLink, token],
  );

  return (
    <WebView
      ref={webViewRef}
      key={token}
      originWhitelist={["*"]}
      source={source}
      style={style}
      forceDarkOn={false}
      incognito
      cacheEnabled={false}
      allowFileAccess={false}
      allowFileAccessFromFileURLs={false}
      allowUniversalAccessFromFileURLs={false}
      allowsLinkPreview={false}
      javaScriptCanOpenWindowsAutomatically={false}
      setSupportMultipleWindows={false}
      sharedCookiesEnabled={false}
      thirdPartyCookiesEnabled={false}
      geolocationEnabled={false}
      mixedContentMode="never"
      dataDetectorTypes="none"
      onLayout={(event) => {
        viewWidthRef.current = event.nativeEvent.layout.width;
      }}
      injectedJavaScriptBeforeContentLoaded={bridgeScript}
      injectedJavaScript={bridgeScript}
      onMessage={handleMessage}
      onLoadEnd={onLoaded}
      onShouldStartLoadWithRequest={(request) => {
        const isCanvasDocument =
          request.url === "about:blank" ||
          request.url.startsWith("data:text/html");
        if (
          loadedTokenRef.current !== token &&
          isCanvasDocument &&
          request.isTopFrame !== false
        ) {
          loadedTokenRef.current = token;
          return true;
        }
        return false;
      }}
    />
  );
}

const delimitedToHtml = (
  colors: Colors,
  text: string,
  delimiter: "," | "\t",
) => {
  const rows = text
    .trim()
    .split(/\r?\n/)
    .slice(0, 200)
    .map((line) => line.split(delimiter).slice(0, 24));
  const table = rows
    .map(
      (row, rowIndex) =>
        `<tr>${row
          .map((cell) =>
            rowIndex === 0
              ? `<th>${escapeHtml(cell)}</th>`
              : `<td>${escapeHtml(cell)}</td>`,
          )
          .join("")}</tr>`,
    )
    .join("");
  return `<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<style>
html, body { margin: 0; background: ${colors.background}; color: ${colors.text}; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
body { padding: 16px; }
.wrap { overflow: auto; border: 1px solid ${colors.border}; border-radius: 12px; background: ${colors.surface}; }
table { border-collapse: collapse; min-width: 100%; font-size: 13px; }
th, td { border-bottom: 1px solid ${colors.border}; border-right: 1px solid ${colors.border}; padding: 8px 10px; text-align: left; vertical-align: top; }
th { position: sticky; top: 0; background: ${colors.muted}; font-weight: 600; }
</style>
</head>
<body><div class="wrap"><table>${table}</table></div></body>
</html>`;
};

const imageBase64 = async (uri: string): Promise<string> => {
  const inline = /^data:[^,]*;base64,(.*)$/s.exec(uri);
  if (inline?.[1]) return inline[1];
  if (uri.startsWith("file:")) return await new File(uri).base64();
  return await new File(await namedLocalCopy(uri, "image")).base64();
};

const viewerCacheKey = (
  artifact: ChatArtifact,
  preferDeviceId: string | null,
  theme: string,
): string | null => {
  const payload = artifact.payload;
  let target: string | null;
  if (payload.kind === "url") target = payload.url;
  else if (payload.kind === "office") target = `office:${payload.previewRef.sessionId}`;
  else if (payload.kind === "pdf" && payload.localUri) target = payload.localUri;
  else if (payload.kind === "media" && payload.asset.kind === "text") return null;
  else if (payload.kind === "source-diff" && payload.patch) return null;
  else target = artifactPrimaryFilePath(payload);
  if (!target) return null;
  if (target.startsWith("data:")) target = `data:${artifact.id}:${target.length}`;
  const subKind = payload.kind === "media" ? payload.asset.kind : "";
  return [
    artifact.conversationId,
    payload.kind,
    subKind,
    target,
    preferDeviceId ?? "",
    theme,
  ].join("|");
};

const loadedUri = (loaded: LoadedArtifact): string | null =>
  loaded.kind === "image" ||
  loaded.kind === "pdf" ||
  loaded.kind === "audio" ||
  loaded.kind === "video" ||
  loaded.kind === "url"
    ? loaded.uri
    : null;

const loadedStillThere = (loaded: LoadedArtifact): boolean => {
  const uri = loadedUri(loaded);
  if (!uri || !/^file:/i.test(uri)) return true;
  try {
    return new File(uri).exists;
  } catch {
    return false;
  }
};

const sameLoad = (
  cached: { value: LoadedArtifact; revision: string | null },
  next: LoadedArtifact,
  nextRevision: string | null,
): boolean => {
  const value = cached.value;
  if (value.kind !== next.kind) return false;
  if ("html" in value && "html" in next) return value.html === next.html;
  if ("text" in value && "text" in next) return value.text === next.text;
  return cached.revision !== null && cached.revision === nextRevision;
};

const fileSize = (uri: string): number => {
  try {
    return new File(uri).size ?? 0;
  } catch {
    return 0;
  }
};

const loadedTextChars = (loaded: LoadedArtifact): number =>
  "html" in loaded ? loaded.html.length : "text" in loaded ? loaded.text.length : 0;

export function ArtifactViewerContent({
  artifact: openedArtifact,
  access,
  onClose,
  siblings: openedSiblings,
  onNavigate,
  deviceIdOf,
}: ArtifactViewerContentProps) {
  const [trailState, setTrailState] = useState<{
    root: ChatArtifact | null;
    entries: FolderTrailEntry[];
  }>({ root: null, entries: [] });
  const trail = useMemo(
    () => (trailState.root === openedArtifact ? trailState.entries : []),
    [openedArtifact, trailState],
  );
  const top = trail[trail.length - 1] ?? null;
  const preferDeviceId =
    top?.preferDeviceId ??
    (openedArtifact && deviceIdOf ? deviceIdOf(openedArtifact) : null);
  const shownArtifact = top?.artifact ?? openedArtifact;
  const artifact = useMemo(() => viewedArtifact(shownArtifact), [shownArtifact]);
  const siblings = useMemo(
    () => (trail.length > 0 ? undefined : openedSiblings?.map(viewedArtifact)),
    [openedSiblings, trail.length],
  );
  const popTrail = useCallback(() => {
    setTrailState((current) => ({
      root: openedArtifact,
      entries: (current.root === openedArtifact ? current.entries : []).slice(0, -1),
    }));
  }, [openedArtifact]);
  const onBack = trail.length > 0 ? popTrail : undefined;
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const viewedDrivePath =
    "driveBacked" in artifact.payload && artifact.payload.driveBacked === true
      ? artifactPrimaryFilePath(artifact.payload)
      : null;
  const driveRevision = useDriveFileRevision(viewedDrivePath);
  const cacheKey = useMemo(() => {
    const key = viewerCacheKey(artifact, preferDeviceId, colors.background);
    return key && driveRevision ? `${key}|${driveRevision}` : key;
  }, [artifact, colors.background, driveRevision, preferDeviceId]);
  const cachedEntry = useMemo(
    () => cachedViewerEntry<LoadedArtifact>(cacheKey, loadedStillThere),
    [cacheKey],
  );
  const [result, setResult] = useState<{
    artifact: ChatArtifact;
    key: string | null;
    loaded: LoadedArtifact | null;
    error: string | null;
  } | null>(null);
  const current =
    result &&
    (result.artifact === artifact || (cacheKey !== null && result.key === cacheKey))
      ? result
      : null;
  const meetStellaGuideSource = useMeetStellaGuideSource();
  const isMeetStellaGuide =
    artifact.payload.kind === "canvas-html" &&
    artifact.payload.filePath === MEET_STELLA_GUIDE_PATH;
  const loaded = current?.loaded ?? cachedEntry?.value ?? null;
  const error = current?.error ?? null;
  const loading = !isMeetStellaGuide && !loaded && !error;
  const resultRef = useRef(result);
  resultRef.current = result;

  const [progress, setProgress] = useState<{
    received: number;
    total: number;
  } | null>(null);
  useEffect(() => {
    setProgress(null);
    const filePath = artifactPrimaryFilePath(artifact.payload);
    if (!filePath) return;
    return subscribeLinkedFileProgress(filePath, (received, total) =>
      setProgress({ received, total }),
    );
  }, [artifact]);

  const openFolderEntry = useCallback(
    (entry: DeviceFolderEntry) => {
      if (loaded?.kind !== "folder") return;
      tapLight();
      const child = stellaFileChatArtifact(entry.path, artifact.conversationId);
      setTrailState((current) => ({
        root: openedArtifact,
        entries: [
          ...(current.root === openedArtifact ? current.entries : []),
          { artifact: child, preferDeviceId: loaded.deviceId },
        ],
      }));
    },
    [artifact, loaded, openedArtifact],
  );

  const canvasLocation = useMemo(
    () =>
      artifact.payload.kind === "canvas-html"
        ? canvasDocumentLocation(
            artifact.payload.filePath,
            artifact.payload.driveBacked === true,
          )
        : null,
    [artifact.payload],
  );
  const openCanvasLink = useCallback(
    (link: CanvasLink) => {
      if (link.kind === "web" || link.kind === "external") {
        void openWebLink(link.url).then((opened) => {
          if (!opened) Alert.alert("Couldn't open this link", link.url);
        });
        return;
      }
      if (link.kind === "app") {
        onClose();
        requestOpenApp(link.slug);
        return;
      }
      if (link.kind !== "drive" && link.kind !== "device") return;
      tapLight();
      const child = stellaFileChatArtifact(
        link.kind === "drive" ? driveLinkTarget(link.path) : link.path,
        artifact.conversationId,
      );
      setTrailState((current) => ({
        root: openedArtifact,
        entries: [
          ...(current.root === openedArtifact ? current.entries : []),
          {
            artifact: child,
            preferDeviceId: link.kind === "device" ? preferDeviceId : null,
          },
        ],
      }));
    },
    [artifact.conversationId, onClose, openedArtifact, preferDeviceId],
  );

  const shownFolder = loaded?.kind === "folder" ? loaded : null;
  const title = shownFolder
    ? folderName(shownFolder.listing.path)
    : artifactTitle(artifact.payload);

  const neighbours = useMemo(
    () => imageNeighbours(artifact, siblings),
    [artifact, siblings],
  );
  const onSwipe = useCallback(
    (direction: SwipeDirection) => {
      const target =
        direction === "next" ? neighbours.next : neighbours.previous;
      if (!target || !onNavigate) return;
      tapLight();
      onNavigate(target);
    },
    [neighbours, onNavigate],
  );
  const swipeable =
    Boolean(onNavigate) && Boolean(neighbours.previous || neighbours.next);

  const isVideo =
    artifact.payload.kind === "media" && artifact.payload.asset.kind === "video";
  const [pendingPoster, setPendingPoster] = useState<string | null>(null);
  useEffect(() => {
    setPendingPoster(null);
    if (artifact.payload.kind !== "media") return;
    if (artifact.payload.asset.kind !== "video") return;
    if ("driveBacked" in artifact.payload && artifact.payload.driveBacked === true) return;
    const filePath = artifactPrimaryFilePath(artifact.payload);
    if (!filePath) return;
    let alive = true;
    void requestEvidencePreview({
      filePath,
      kind: "video",
      conversationId: artifact.conversationId,
      access,
    })
      .then((preview) => {
        if (alive && preview.kind === "video") setPendingPoster(preview.posterUri);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [artifact, access]);

  const [sharing, setSharing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [linking, setLinking] = useState(false);
  const runBusy = useCallback(
    async (
      busy: boolean,
      setBusy: (value: boolean) => void,
      run: () => Promise<unknown>,
      failure: string,
    ) => {
      if (busy) return false;
      setBusy(true);
      try {
        await run();
        return true;
      } catch {
        notifyError();
        Alert.alert(failure);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [],
  );
  const shareFile = useCallback(
    (run: () => Promise<unknown>, failure: string) =>
      runBusy(sharing, setSharing, run, failure),
    [runBusy, sharing],
  );
  const copy = useCallback(
    async (run: () => Promise<unknown>, failure: string) => {
      try {
        await run();
        notifySuccess();
        return true;
      } catch {
        notifyError();
        Alert.alert(failure);
        return false;
      }
    },
    [],
  );
  const canvas =
    artifact.payload.kind === "canvas-html" ? artifact.payload : null;
  const canvasIdentity = useMemo(
    () => ({
      canvas: canvas
        ? (canvas.slug ?? canvas.filePath.split(/[\\/]/).pop()?.replace(/\.html?$/i, "") ?? "canvas")
        : "canvas",
      title: canvas ? artifactTitle(canvas) : "Canvas",
    }),
    [canvas],
  );
  // The guide every app carries isn't the person's own canvas to share.
  const canvasShare = useCanvasShareToggle(
    canvas && canvas.filePath !== MEET_STELLA_GUIDE_PATH ? canvasShareDocumentFor(canvas) : null,
    loaded?.kind === "canvas-html" ? loaded.html : null,
    canvas?.title,
    canvas?.driveBacked ? canvas.filePath.replace(/^\/+/u, "") : null,
  );

  const fileTarget = useMemo(() => {
    const payload = artifact.payload;
    if (!loaded || loaded.kind === "folder" || payload.kind === "url") return null;
    const primary = artifactPrimaryFilePath(payload);
    const driveBacked = "driveBacked" in payload && payload.driveBacked === true;
    const shown = loadedUri(loaded);
    const localUri = shown && /^(?:file|data|https?):/i.test(shown) ? shown : null;
    const text = "text" in loaded ? loaded.text : null;
    const drivePath = primary && driveBacked ? primary : null;
    const devicePath = primary && !driveBacked && isDevicePath(primary) ? primary : null;
    if (!drivePath && !devicePath && !localUri && text === null) return null;
    const name = artifactFileName(payload);
    const mimeType =
      contentTypeFromName(name) ??
      (loaded.kind === "image"
        ? "image/png"
        : loaded.kind === "pdf"
          ? "application/pdf"
          : text !== null
            ? "text/plain"
            : "application/octet-stream");
    return { drivePath, devicePath, localUri, text, name, mimeType };
  }, [artifact.payload, loaded]);

  const fileActions = useMemo<PopoverAction[]>(() => {
    if (!fileTarget) return [];
    const { drivePath, devicePath, localUri, text, name, mimeType } = fileTarget;
    const bytesUri = async (): Promise<string> => {
      if (localUri) return localUri;
      if (text !== null) return writeTextCopy(text, name);
      const located =
        drivePath ?? (devicePath ? ((await locateDeviceFile(devicePath))?.drivePath ?? null) : null);
      if (!located) throw new Error("This file can't be saved from the phone.");
      return await resolveCloudDriveFileUri(located);
    };
    return [
      {
        key: "download",
        icon: "download",
        accessibilityLabel: "Download",
        loading: saving,
        onPress: () =>
          runBusy(
            saving,
            setSaving,
            async () => saveFileToDevice(await bytesUri(), { name, mimeType }),
            "Couldn't save the file",
          ),
      },
      ...(canvasShare
        ? []
        : [
            {
              key: "share",
              icon: "share" as const,
              accessibilityLabel: "Share link",
              loading: linking,
              onPress: () =>
                runBusy(
                  linking,
                  setLinking,
                  async () => {
                    const url = await publicFileLink({
                      drivePath,
                      devicePath,
                      localUri: localUri ?? (text !== null ? writeTextCopy(text, name) : null),
                      name,
                      mimeType,
                    });
                    await shareLink(url, name);
                  },
                  "Couldn't share the file",
                ),
            },
          ]),
    ];
  }, [canvasShare, fileTarget, linking, runBusy, saving]);

  const actions = useMemo<PopoverAction[]>(() => {
    if (!loaded) return [];
    if (canvas && canvasShare) {
      return [
        ...fileActions,
        {
          key: "canvas-link",
          icon: "globe",
          accessibilityLabel: canvasShare.isPublic
            ? "Make canvas private"
            : "Make canvas public and copy its link",
          active: canvasShare.isPublic,
          loading: canvasShare.busy,
          confirm: true,
          onPress: async () => {
            try {
              const isPublic = await canvasShare.toggle();
              if (isPublic) notifySuccess();
              else tapLight();
              return isPublic;
            } catch (error) {
              notifyError();
              Alert.alert("Couldn't change the canvas link", canvasShareFailureReason(error));
              return false;
            }
          },
        },
      ];
    }
    switch (loaded.kind) {
      case "image": {
        const uri = loaded.uri;
        return [
          {
            key: "copy",
            icon: "copy",
            accessibilityLabel: "Copy image",
            confirm: true,
            onPress: () =>
              copy(
                async () => Clipboard.setImageAsync(await imageBase64(uri)),
                "Couldn't copy the image",
              ),
          },
          ...fileActions,
        ];
      }
      case "markdown":
      case "text": {
        const text = loaded.text;
        return [
          {
            key: "copy",
            icon: "copy",
            accessibilityLabel: "Copy text",
            confirm: true,
            onPress: () =>
              copy(() => Clipboard.setStringAsync(text), "Couldn't copy the text"),
          },
          ...(fileActions.length > 0
            ? fileActions
            : [
                {
                  key: "share",
                  icon: "share" as const,
                  accessibilityLabel: "Share text",
                  onPress: () =>
                    shareFile(
                      () => Share.share({ message: text }),
                      "Couldn't share the text",
                    ),
                },
              ]),
        ];
      }
      case "url": {
        if (artifact.payload.kind !== "url") return fileActions;
        const url = loaded.uri;
        return [
          {
            key: "copy",
            icon: "copy",
            accessibilityLabel: "Copy link",
            confirm: true,
            onPress: () =>
              copy(() => Clipboard.setStringAsync(url), "Couldn't copy the link"),
          },
          {
            key: "share",
            icon: "share",
            accessibilityLabel: "Share link",
            onPress: () =>
              shareFile(() => Share.share({ url }), "Couldn't share the link"),
          },
        ];
      }
      default:
        return fileActions;
    }
  }, [artifact.payload.kind, canvas, canvasShare, copy, fileActions, loaded, shareFile]);

  useEffect(() => {
    if (isMeetStellaGuide) return;
    const settled = resultRef.current;
    if (settled?.loaded && cacheKey !== null && settled.key === cacheKey) return;
    let cancelled = false;
    const controller = new AbortController();
    let materialized: ArtifactMediaFile | null = null;
    let sourceModifiedAt: number | null = null;

    const materialize = (
      bytes: Uint8Array,
      mimeType: string,
      sourcePath: string,
    ): string => {
      const file = writeArtifactMediaFile(bytes, mimeType, sourcePath);
      if (cancelled) file.remove();
      else materialized = file;
      return file.uri;
    };

    const load = async () => {
      const payload = artifact.payload;
      if (payload.kind === "url") {
        return { kind: "url" as const, uri: payload.url };
      }
      if (payload.kind === "media" && payload.asset.kind === "text") {
        return { kind: "text" as const, text: payload.asset.text };
      }
      if (payload.kind === "pdf" && payload.localUri) {
        return { kind: "pdf" as const, uri: payload.localUri };
      }
      if (payload.kind === "media" && payload.asset.kind === "image") {
        const filePath = payload.asset.filePaths[0];
        if (filePath && /^(?:file|https?|data):/i.test(filePath)) {
          return { kind: "image" as const, uri: filePath };
        }
      }
      if (payload.kind === "canvas-html" && payload.driveBacked) {
        const html = await loadDriveHtml(payload.filePath, controller.signal);
        return {
          kind: "canvas-html" as const,
          html: prepareDocumentHtml(html),
        };
      }
      if ("driveBacked" in payload && payload.driveBacked === true) {
        const drivePath = artifactPrimaryFilePath(payload);
        if (!drivePath) {
          throw new Error("This artifact does not have a mobile preview yet.");
        }
        const uri = await resolveCloudDriveFileUri(drivePath);
        const fetchText = async () => {
          const response = await fetchWithinDeadline(uri, undefined, {
          label: "Loading this file from your Drive",
          timeoutMs: transferBudgetMs(null),
          signal: controller.signal,
        });
          if (!response.ok) throw new Error("This file is no longer available.");
          return response.text();
        };
        if (payload.kind === "pdf") return { kind: "pdf" as const, uri };
        if (payload.kind === "markdown") {
          return { kind: "markdown" as const, text: await fetchText() };
        }
        if (payload.kind === "file-artifact") {
          if (payload.artifactKind === "delimited-table") {
            const delimiter = drivePath.toLowerCase().endsWith(".tsv") ? "\t" : ",";
            return {
              kind: "html" as const,
              html: delimitedToHtml(colors, await fetchText(), delimiter),
            };
          }
          return { kind: "url" as const, uri };
        }
        if (payload.kind === "media") {
          if (payload.asset.kind === "image") return { kind: "image" as const, uri };
          if (payload.asset.kind === "audio") return { kind: "audio" as const, uri };
          if (payload.asset.kind === "video") {
            return { kind: "video" as const, uri, posterUri: null };
          }
          const response = await fetchWithinDeadline(uri, undefined, {
          label: "Loading this file from your Drive",
          timeoutMs: transferBudgetMs(null),
          signal: controller.signal,
        });
          if (!response.ok) throw new Error("This file is no longer available.");
          const contentType = response.headers.get("content-type") ?? "";
          if (/^(?:text\/|application\/(?:json|xml|javascript))/i.test(contentType)) {
            return { kind: "text" as const, text: await response.text() };
          }
          return { kind: "url" as const, uri };
        }
        return { kind: "url" as const, uri };
      }
      if (payload.kind === "office") {
        const officeAccess = access ?? (await soleOnlineComputerAccess());
        if (!officeAccess) {
          throw new Error(
            "The computer that made this document isn't online. Open Stella on it, then try again.",
          );
        }
        return {
          kind: "html-document" as const,
          html: prepareDocumentHtml(
            await loadExistingOfficePreviewHtml(
              officeAccess,
              artifact.conversationId,
              payload.previewRef.sessionId,
              controller.signal,
            ),
          ),
        };
      }
      const filePath = artifactPrimaryFilePath(payload);
      if (!filePath) {
        throw new Error("This artifact does not have a mobile preview yet.");
      }
      let source: LinkedFileSource | null = null;
      if (isDevicePath(filePath)) {
        assertReadableOnPairedComputer(filePath);
        source = await resolveLinkedFile(access, artifact.conversationId, filePath, {
          signal: controller.signal,
          preferDeviceId,
        }).catch((caught: unknown) => {
          throw isLinkedFileMissingError(caught)
            ? new Error("This file is no longer available.")
            : caught;
        });
        sourceModifiedAt =
          source.kind === "device" ? (source.stat?.modifiedAt ?? null) : null;
        if (linkedSourceIsFolder(source)) {
          return {
            kind: "folder" as const,
            listing: await listLinkedFolder(
              source,
              artifact.conversationId,
              filePath,
              controller.signal,
            ),
            deviceId: linkedSourceDeviceId(source),
            deviceName:
              source.kind === "device"
                ? source.target.deviceName
                : source.deviceName,
          };
        }
      }
      if (
        payload.kind === "file-artifact" &&
        payload.artifactKind !== "delimited-table"
      ) {
        if (!source) {
          throw new Error("This artifact does not have a mobile preview yet.");
        }
        if (source.kind === "drive") {
          return {
            kind: "url" as const,
            uri: await resolveCloudDriveFileUri(source.drivePath),
          };
        }
        try {
          return {
            kind: "html-document" as const,
            html: prepareDocumentHtml(
              await renderLinkedOfficePreview(
                source,
                artifact.conversationId,
                filePath,
                controller.signal,
              ),
            ),
          };
        } catch (caught) {
          if (controller.signal.aborted) throw caught;
          const located = await locateDeviceFile(filePath);
          if (!located?.drivePath) throw caught;
          return {
            kind: "url" as const,
            uri: await resolveCloudDriveFileUri(located.drivePath),
          };
        }
      }

      if (payload.kind === "media" && payload.asset.kind === "video") {
        const preview = await requestEvidencePreview({
          filePath,
          kind: "video",
          conversationId: artifact.conversationId,
          access,
        }).catch(() => null);
        const cached = cachedEvidenceSourceUri(filePath);
        if (cached) {
          return {
            kind: "video" as const,
            uri: cached,
            posterUri: preview?.kind === "video" ? preview.posterUri : null,
          };
        }
      }
      const playable =
        payload.kind === "pdf" ||
        (payload.kind === "media" &&
          (payload.asset.kind === "audio" ||
            payload.asset.kind === "image" ||
            payload.asset.kind === "video"));
      if (playable && source) {
        const media = createArtifactMediaFile(
          source.kind === "device"
            ? (source.stat?.mimeType ?? "application/octet-stream")
            : source.contentType,
          filePath,
        );
        if (cancelled) media.remove();
        else materialized = media;
        await downloadLinkedFile(
          source,
          artifact.conversationId,
          filePath,
          media.file,
          { signal: controller.signal, maxBytes: VIEWER_MEDIA_MAX_BYTES },
        );
        if (payload.kind === "pdf") return { kind: "pdf" as const, uri: media.uri };
        if (payload.kind === "media" && payload.asset.kind === "audio") {
          return { kind: "audio" as const, uri: media.uri };
        }
        if (payload.kind === "media" && payload.asset.kind === "image") {
          return { kind: "image" as const, uri: media.uri };
        }
        return { kind: "video" as const, uri: media.uri, posterUri: null };
      }
      const holderId = source ? linkedSourceDeviceId(source) : null;
      const result = await readLinkedArtifactFile(
        access,
        artifact.conversationId,
        filePath,
        controller.signal,
        { preferDeviceId },
      );
      if (result.missing) throw new Error("This file is no longer available.");

      if (payload.kind === "canvas-html") {
        const html = await embedRelativeHtmlAssets(
          bytesToText(result.bytes),
          filePath,
          async ({ path, kind }) => {
            const asset = await readLinkedArtifactFile(
              access,
              artifact.conversationId,
              path,
              controller.signal,
              { preferDeviceId: holderId, maxBytes: CANVAS_ASSET_MAX_BYTES },
            );
            if (asset.missing || asset.sizeBytes > CANVAS_ASSET_MAX_BYTES) {
              return null;
            }
            if (kind === "text") return bytesToText(asset.bytes);
            const embeddable =
              kind === "image"
                ? asset.mimeType.startsWith("image/")
                : /^(?:video|audio)\//.test(asset.mimeType);
            return embeddable ? bytesToDataUri(asset.bytes, asset.mimeType) : null;
          },
          controller.signal,
        );
        return {
          kind: "canvas-html" as const,
          html: prepareDocumentHtml(html),
        };
      }
      if (payload.kind === "markdown") {
        let imageBytes = 0;
        const text = await rewriteRelativeMarkdownImages(
          bytesToText(result.bytes),
          filePath,
          async (imagePath) => {
            const image = await readLinkedArtifactFile(
              access,
              artifact.conversationId,
              imagePath,
              controller.signal,
              { preferDeviceId: holderId, maxBytes: CANVAS_ASSET_MAX_BYTES },
            );
            if (
              image.missing ||
              image.sizeBytes > CANVAS_ASSET_MAX_BYTES ||
              !image.mimeType.startsWith("image/") ||
              imageBytes + image.bytes.byteLength > MARKDOWN_IMAGES_MAX_BYTES
            ) {
              return null;
            }
            imageBytes += image.bytes.byteLength;
            return bytesToDataUri(image.bytes, image.mimeType);
          },
          controller.signal,
        );
        return { kind: "markdown" as const, text };
      }
      if (payload.kind === "source-diff") {
        return {
          kind: "text" as const,
          text: payload.patch || bytesToText(result.bytes),
        };
      }
      if (
        payload.kind === "file-artifact" &&
        payload.artifactKind === "delimited-table"
      ) {
        const delimiter = filePath.toLowerCase().endsWith(".tsv") ? "\t" : ",";
        return {
          kind: "html" as const,
          html: delimitedToHtml(
            colors,
            bytesToText(result.bytes),
            delimiter,
          ),
        };
      }
      if (payload.kind === "pdf") {
        return {
          kind: "pdf" as const,
          uri: materialize(result.bytes, result.mimeType, filePath),
        };
      }
      if (payload.kind === "media") {
        if (payload.asset.kind === "audio") {
          return {
            kind: "audio" as const,
            uri: materialize(result.bytes, result.mimeType, filePath),
          };
        }
        if (payload.asset.kind === "image") {
          return {
            kind: "image" as const,
            uri: materialize(result.bytes, result.mimeType, filePath),
          };
        }
        if (payload.asset.kind === "video") {
          return {
            kind: "video" as const,
            uri: materialize(result.bytes, result.mimeType, filePath),
            posterUri: null,
          };
        }
      }
      return { kind: "text" as const, text: bytesToText(result.bytes) };
    };

    void load()
      .then((next: LoadedArtifact) => {
        if (cancelled) return;
        const uri = loadedUri(next);
        const fileBytes = materialized ? fileSize(materialized.uri) : 0;
        const revision = materialized
          ? `file:${fileBytes}:${sourceModifiedAt ?? ""}`
          : uri;
        if (cachedEntry && sameLoad(cachedEntry, next, revision)) {
          materialized?.remove();
          materialized = null;
          setResult({ artifact, key: cacheKey, loaded: cachedEntry.value, error: null });
          return;
        }
        if (cacheKey !== null && next.kind !== "folder") {
          const owned = storeViewerEntry(cacheKey, next, {
            file: materialized,
            fileBytes,
            textChars: loadedTextChars(next),
            expiresAt: uri && /^https?:/i.test(uri) ? cloudDriveUrlExpiry(uri) : null,
            revision,
          });
          if (owned) materialized = null;
        }
        setResult({ artifact, key: cacheKey, loaded: next, error: null });
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        if (cachedEntry) return;
        setResult({
          artifact,
          key: cacheKey,
          loaded: null,
          error: caught instanceof Error ? caught.message : String(caught),
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
      materialized?.remove();
    };
  }, [access, artifact, cacheKey, cachedEntry, colors, isMeetStellaGuide, preferDeviceId]);

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
        <View style={styles.body}>
          {isMeetStellaGuide ? (
            <BuiltInViewBody
              filePath={MEET_STELLA_GUIDE_VIEW_PATH}
              title={MEET_STELLA_GUIDE_TITLE}
              source={meetStellaGuideSource}
            />
          ) : (loading || error) && swipeable ? (
            <SwipeArea onSwipe={onSwipe}>
              <View style={styles.center}>
                {loading ? (
                  <ActivityIndicator color={colors.textMuted} />
                ) : (
                  <Text style={styles.error}>{error}</Text>
                )}
              </View>
            </SwipeArea>
          ) : loading && isVideo ? (
            <View style={styles.body}>
              <PosterCover posterUri={pendingPoster} colors={colors} />
              {progress ? (
                <View pointerEvents="none" style={styles.progressOverlay}>
                  <Text style={styles.progressPill}>
                    {`${formatFileSize(progress.received)} / ${formatFileSize(progress.total)}`}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : loading ? (
            <View style={styles.center}>
              <ActivityIndicator color={colors.textMuted} />
              {progress ? (
                <Text style={styles.progress}>
                  {`${formatFileSize(progress.received)} / ${formatFileSize(progress.total)}`}
                </Text>
              ) : null}
            </View>
          ) : error ? (
            <View style={styles.center}>
              <Text style={styles.error}>{error}</Text>
            </View>
          ) : loaded?.kind === "url" ? (
            <WebView
              source={{ uri: loaded.uri }}
              style={styles.webview}
              startInLoadingState
              renderLoading={() => (
                <View style={styles.center}>
                  <ActivityIndicator color={colors.textMuted} />
                </View>
              )}
            />
          ) : loaded?.kind === "canvas-html" ? (
            <CanvasDocumentWebView
              html={loaded.html}
              style={styles.documentWebview}
              location={canvasLocation}
              identity={canvasIdentity}
              onOpenLink={openCanvasLink}
            />
          ) : loaded?.kind === "html-document" ? (
            <DocumentWebView
              html={loaded.html}
              style={styles.documentWebview}
            />
          ) : loaded?.kind === "folder" ? (
            <DeviceFolderView
              listing={loaded.listing}
              colors={colors}
              onOpen={openFolderEntry}
            />
          ) : loaded?.kind === "pdf" ? (
            <WebView
              originWhitelist={["*"]}
              source={{ uri: loaded.uri }}
              style={styles.documentWebview}
              allowFileAccess
              forceDarkOn={false}
            />
          ) : loaded?.kind === "audio" ? (
            <AudioPlayerView uri={loaded.uri} />
          ) : loaded?.kind === "video" ? (
            <VideoPlayerView
              key={loaded.uri}
              uri={loaded.uri}
              posterUri={loaded.posterUri ?? pendingPoster}
              colors={colors}
            />
          ) : loaded?.kind === "html" ? (
            <DocumentWebView
              html={loaded.html}
              style={styles.webview}
            />
          ) : loaded?.kind === "image" ? (
            <ZoomableImageView
              key={loaded.uri}
              uri={loaded.uri}
              accessibilityLabel={title}
              hasPrevious={Boolean(neighbours.previous)}
              hasNext={Boolean(neighbours.next)}
              {...(swipeable ? { onSwipe } : {})}
              {...(onClose ? { onDismiss: onClose } : {})}
            />
          ) : loaded?.kind === "markdown" ? (
            <ScrollView
              contentContainerStyle={styles.scrollContent}
            >
              <AssistantMarkdown text={loaded.text} colors={colors} embeddedImages />
            </ScrollView>
          ) : loaded?.kind === "text" ? (
            <ScrollView
              contentContainerStyle={styles.scrollContent}
            >
              <Text style={styles.monospace}>{loaded.text}</Text>
            </ScrollView>
          ) : null}
      </View>
      <TopSheetDragHandle>
        <View>
          <FileViewerFooter
            name={title}
            actions={actions}
            onBack={onBack}
            onClose={onClose}
            closeLabel="Close"
          />
        </View>
      </TopSheetDragHandle>
    </View>
  );
}

export function ArtifactViewer({
  artifact,
  access,
  visible,
  onClose,
  siblings,
  onNavigate,
  deviceIdOf,
  bottomReserve = 0,
}: ArtifactViewerProps) {
  const lastRef = useRef<ChatArtifact | null>(null);
  if (artifact) lastRef.current = artifact;
  const shown = artifact ?? lastRef.current;
  return (
    <TopSheet
      visible={visible && Boolean(artifact)}
      onClose={onClose}
      dim={false}
      presentation="overlay"
      bottomReserve={bottomReserve}
    >
      {shown ? (
        <ArtifactViewerContent
          artifact={shown}
          access={access}
          onClose={onClose}
          {...(siblings ? { siblings } : {})}
          {...(onNavigate ? { onNavigate } : {})}
          {...(deviceIdOf ? { deviceIdOf } : {})}
        />
      ) : null}
    </TopSheet>
  );
}

const makeStyles = (colors: ReturnType<typeof useColors>) =>
  StyleSheet.create({
    root: {
      flex: 1,
    },
    body: {
      flex: 1,
    },
    webview: {
      backgroundColor: "transparent",
      flex: 1,
    },
    documentWebview: {
      backgroundColor: DOCUMENT_PAGE_BACKGROUND,
      flex: 1,
    },
    center: {
      alignItems: "center",
      flex: 1,
      justifyContent: "center",
      padding: 24,
    },
    error: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 14,
      lineHeight: 20,
      textAlign: "center",
    },
    scrollContent: {
      padding: 18,
    },
    progress: {
      color: colors.textMuted,
      fontFamily: fonts.sans.regular,
      fontSize: 12,
      marginTop: 10,
    },
    progressOverlay: {
      alignItems: "center",
      bottom: 24,
      left: 0,
      position: "absolute",
      right: 0,
    },
    progressPill: {
      backgroundColor: colors.overlay,
      borderRadius: 10,
      color: "#ffffff",
      fontFamily: fonts.sans.medium,
      fontSize: 12,
      overflow: "hidden",
      paddingHorizontal: 10,
      paddingVertical: 4,
    },
    monospace: {
      color: colors.text,
      fontFamily: fonts.mono.regular,
      fontSize: 12,
      lineHeight: 18,
    },
  });
