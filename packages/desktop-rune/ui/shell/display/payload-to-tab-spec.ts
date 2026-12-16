import { isLinkedFilePath } from "@stella/contracts/device-files";
import {
  CloudFileSource,
  prefetchDriveFile,
} from "@/features/cloud/CloudFileSource";
import { PhonePictureFallback } from "@/shell/display/media-tab/phone-picture";
import { prefetchDisplayFileBytes } from "@/shared/hooks/use-display-file-data";
import { MARKDOWN_PREVIEW_MAX_BYTES } from "./preview-parser";
import { DELIMITED_PREVIEW_MAX_BYTES } from "./parse-delimited-rows";

import { CloudAppViewer } from "@/features/cloud/CloudAppViewer";
import { cloudAppTitles } from "@/features/cloud/cloud-app-title-store";
import { cloudAppIdFromLocation } from "@/features/cloud/open-cloud-app-panel";
import { createElement } from "react";
import { translateNow } from "@/shared/i18n/active-translator";
import { uiState } from "@/platform/ui-state";
import type {
  DisplayPayload,
  DisplayTabPayload,
} from "@stella/contracts/desktop/display-payload";
import { getDisplayPayloadTitle } from "@stella/contracts/desktop/display-payload";
import { chatAttachmentDisplayName } from "@stella/contracts/chat-attachments";
import {
  UrlTabContent,
  MarkdownTabContent,
  SourceDiffTabContent,
  PdfTabContent,
  OfficeTabContent,
  OfficeFileTabContent,
  DelimitedTableTabContent,
  MediaTabContent,
  TrashTabContent,
  preloadMarkdownViewer,
  preloadPdfViewer,
} from "./tab-content";
import {
  CanvasTabContent,
  prefetchDriveCanvasUrl,
  prefetchLocalCanvasUrl,
} from "./canvas-tab/CanvasTabContent";
import { FolderTabContent } from "./FolderTabContent";
import {
  addCanvasHtmlItem,
  canvasDisplayTabId,
  type CanvasHtmlItem,
} from "./canvas-tab/canvas-items";
import type { DisplayTabSpec } from "@/features/workspace-display/types";
import { basenameOf, kindForPath } from "@/features/workspace-display/path-to-viewer";
import { SOURCE_DIFF_TAB_ID } from "@/features/workspace-display/source-diff-batches";
import { registerWorkspaceDisplayPayloadAdapter } from "@/features/workspace-display/open-payload";
import { displayTabKindForPayload } from "@/features/workspace-display/payload-kind";
import {
  recordArtifactFileEntry,
  setFileEntries,
  type FileEntry,
} from "@/features/workspace-display/files-index";


export const createSourceDiffTabSpec = (): DisplayTabSpec => ({
  id: SOURCE_DIFF_TAB_ID,
  kind: "source-diff",
  title: "Code changes",
  tooltip: "Recent file changes",
  metadata: { kind: "source-diff" },
  render: () => createElement(SourceDiffTabContent),
});

export type GeneratedMediaItem = {
  id: string;
  asset: Extract<DisplayPayload, { kind: "media" }>["asset"];
  prompt?: string;
  madeBy?: string;
  createdAt: number;
};

const GENERATED_MEDIA_ITEMS_KEY = "stella-display-generated-media-items";
const GENERATED_MEDIA_ITEMS_CAP = 300;

const isGeneratedMediaItem = (value: unknown): value is GeneratedMediaItem => {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<GeneratedMediaItem>;
  return (
    typeof record.id === "string" &&
    typeof record.createdAt === "number" &&
    record.asset != null &&
    typeof record.asset === "object" &&
    "kind" in record.asset
  );
};

const loadGeneratedMediaItems = (): GeneratedMediaItem[] => {
  try {
    const parsed = JSON.parse(
      uiState.getItem(GENERATED_MEDIA_ITEMS_KEY) || "[]",
    );
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isGeneratedMediaItem)
      .slice(-GENERATED_MEDIA_ITEMS_CAP);
  } catch {
    return [];
  }
};

const persistGeneratedMediaItems = (): void => {
  uiState.setItem(
    GENERATED_MEDIA_ITEMS_KEY,
    JSON.stringify(generatedMediaItems.slice(-GENERATED_MEDIA_ITEMS_CAP)),
  );
};

// @reloadable generated media is read back from the UI state, and registering re-derives open tabs
const generatedMediaItems: GeneratedMediaItem[] = loadGeneratedMediaItems();
const generatedMediaItemIds = new Set(
  generatedMediaItems.map((item) => item.id),
);
let generatedMediaSnapshot: ReadonlyArray<GeneratedMediaItem> = [];

const filePathForMediaItem = (item: GeneratedMediaItem): string | undefined => {
  switch (item.asset.kind) {
    case "image":
      return item.asset.filePaths[0];
    case "video":
    case "audio":
    case "model3d":
    case "download":
      return item.asset.filePath;
    case "text":
      return undefined;
  }
};

const basename = (filePath: string): string =>
  filePath.split(/[\\/]/).pop() || filePath;

/** A file named by its job (a UUID or a long hex id, maybe with `_<n>`) says nothing to a person. */
const MACHINE_NAME = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|[A-Za-z0-9]{20,})(?:[_-]\d+)?(?:\.[A-Za-z0-9]+)?$/i;
const MEDIA_TITLE_MAX = 60;

const mediaKindLabel = (asset: GeneratedMediaItem["asset"]): string | null => {
  switch (asset.kind) {
    case "image": return translateNow("app.media.studio.categoryImage");
    case "video": return translateNow("app.media.studio.categoryVideo");
    case "audio": return translateNow("app.media.studio.categoryAudio");
    default: return null;
  }
};

/** A generated file's title: what it was made from (its prompt), else its file name, else what it is. */
const titleForMediaItem = (item: GeneratedMediaItem): string => {
  const prompt = item.prompt?.trim().split("\n")[0]?.trim();
  if (prompt) return prompt.length > MEDIA_TITLE_MAX ? `${prompt.slice(0, MEDIA_TITLE_MAX - 1).trimEnd()}…` : prompt;
  const filePath = filePathForMediaItem(item);
  const name = filePath ? basename(filePath) : "";
  if (name && !MACHINE_NAME.test(name)) return name;
  return mediaKindLabel(item.asset) ?? (name || "Text");
};

const toFileEntry = (item: GeneratedMediaItem): FileEntry => {
  const payload: DisplayPayload = {
    kind: "media",
    asset: item.asset,
    createdAt: item.createdAt,
    ...(item.prompt ? { prompt: item.prompt } : {}),
    ...(item.madeBy ? { madeBy: item.madeBy } : {}),
  };
  const filePath = filePathForMediaItem(item);
  return {
    source: "media",
    id: item.id,
    kind: displayTabKindForPayload(payload),
    title: titleForMediaItem(item),
    ...(filePath ? { filePath } : {}),
    createdAt: item.createdAt,
    payload,
  };
};

const refreshGeneratedMediaSnapshot = () => {
  generatedMediaSnapshot = generatedMediaItems.slice();
  setFileEntries("media", generatedMediaItems.map(toFileEntry));
};

refreshGeneratedMediaSnapshot();

const hashText = (text: string): string => {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 33) ^ text.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
};

/** Forgets every generated file this device lists (a phone's sign-out: the next account never sees the last one's pictures or prompts). */
export const forgetGeneratedMediaItems = (): void => {
  generatedMediaItems.length = 0;
  generatedMediaItemIds.clear();
  refreshGeneratedMediaSnapshot();
  persistGeneratedMediaItems();
};

export const idForMediaPayload = (
  payload: Extract<DisplayPayload, { kind: "media" }>,
): string => {
  const { asset } = payload;
  switch (asset.kind) {
    case "image":
      return `image:${asset.filePaths.join("|")}`;
    case "video":
    case "audio":
    case "model3d":
    case "download":
      return `${asset.kind}:${asset.filePath}`;
    case "text":
      return `text:${payload.jobId ?? `${payload.createdAt}:${hashText(asset.text)}`}`;
  }
};

const addGeneratedMediaItem = (
  payload: Extract<DisplayPayload, { kind: "media" }>,
): ReadonlyArray<GeneratedMediaItem> => {
  const payloads =
    payload.asset.kind === "image" && payload.asset.filePaths.length > 1
      ? payload.asset.filePaths.map((filePath) => ({
          ...payload,
          asset: { kind: "image" as const, filePaths: [filePath] },
        }))
      : [payload];

  for (const entry of payloads) {
    const id = idForMediaPayload(entry);
    if (!generatedMediaItemIds.has(id)) {
      generatedMediaItemIds.add(id);
      generatedMediaItems.push({
        id,
        asset: entry.asset,
        ...(entry.prompt ? { prompt: entry.prompt } : {}),
        ...(entry.madeBy ? { madeBy: entry.madeBy } : {}),
        createdAt: entry.createdAt,
      });
    }
  }
  refreshGeneratedMediaSnapshot();
  persistGeneratedMediaItems();
  return generatedMediaSnapshot;
};

const selectedIdForMediaPayload = (
  payload: Extract<DisplayPayload, { kind: "media" }>,
): string =>
  payload.asset.kind === "image" && payload.asset.filePaths.length > 1
    ? `image:${payload.asset.filePaths[0] ?? ""}`
    : idForMediaPayload(payload);

export const removeGeneratedMediaItem = (
  id: string,
): ReadonlyArray<GeneratedMediaItem> => {
  const idx = generatedMediaItems.findIndex((item) => item.id === id);
  if (idx === -1) return generatedMediaSnapshot;
  generatedMediaItems.splice(idx, 1);
  generatedMediaItemIds.delete(id);
  refreshGeneratedMediaSnapshot();
  persistGeneratedMediaItems();
  return generatedMediaSnapshot;
};

const rememberInFiles = (spec: DisplayTabSpec): DisplayTabSpec => spec;

const indexInFiles = (
  spec: DisplayTabSpec,
  payload: DisplayTabPayload,
  filePath?: string,
): DisplayTabSpec => {
  if (payload.cloudDrivePath) return spec;
  recordArtifactFileEntry({
    id: spec.id,
    kind: spec.kind,
    title: spec.title,
    ...(filePath ? { filePath } : {}),
    createdAt: ("createdAt" in payload ? payload.createdAt : null) ?? Date.now(),
    payload,
  });
  return rememberInFiles(spec);
};

const localPayloadToTabSpec = (
  payload: DisplayTabPayload,
): DisplayTabSpec => {
  const title = getDisplayPayloadTitle(payload);

  switch (payload.kind) {
    case "canvas-html": {
      if (payload.cloudDrivePath) {
        const item: CanvasHtmlItem = {
          id: payload.filePath,
          filePath: payload.filePath,
          title: title || basenameOf(payload.filePath),
          createdAt: payload.createdAt,
          cloudDrivePath: payload.cloudDrivePath,
          ...(payload.cloudDriveOwner ? { driveOwner: payload.cloudDriveOwner } : {}),
        };
        return {
          id: canvasDisplayTabId(payload.filePath),
          kind: "canvas",
          title: item.title,
          tooltip: payload.cloudDrivePath,
          metadata: { kind: "canvas-html", filePath: payload.filePath },
          render: () => createElement(CanvasTabContent, { item }),
        };
      }
      const items = addCanvasHtmlItem(payload);
      const item = items.find((entry) => entry.filePath === payload.filePath)!;
      return rememberInFiles({
        id: canvasDisplayTabId(payload.filePath),
        kind: "canvas",
        title: item.title,
        tooltip: payload.filePath,
        metadata: { kind: "canvas-html", filePath: payload.filePath },
        render: () => createElement(CanvasTabContent, { item }),
      });
    }

    case "url":
      return indexInFiles(
        {
          id: payload.tabId,
          kind: "url",
          title,
          ...(payload.tooltip ? { tooltip: payload.tooltip } : {}),
          metadata: { kind: "url", url: payload.url },
          render: () =>
            createElement(UrlTabContent, {
              url: payload.url,
              title,
            }),
        },
        payload,
      );

    case "markdown":
      return indexInFiles(
        {
          id: `markdown:${payload.filePath}`,
          kind: "markdown",
          title,
          tooltip: payload.filePath,
          metadata: { kind: "markdown", filePath: payload.filePath },
          render: () =>
            createElement(MarkdownTabContent, {
              filePath: payload.filePath,
              ...(payload.title ? { title: payload.title } : {}),
            }),
        },
        payload,
        payload.filePath,
      );

    case "source-diff":
      return indexInFiles(createSourceDiffTabSpec(), payload);

    case "office": {
      const sourcePath = payload.previewRef.sourcePath;
      const kind = kindForPath(sourcePath);
      return indexInFiles(
        {
          id: `office:${sourcePath}`,
          kind:
            kind === "office-spreadsheet" || kind === "office-slides"
              ? kind
              : "office-document",
          title,
          tooltip: sourcePath,
          metadata: { kind: "office", sourcePath },
          render: () =>
            createElement(OfficeTabContent, { previewRef: payload.previewRef }),
        },
        payload,
        sourcePath,
      );
    }

    case "file-artifact":
      return indexInFiles(
        {
          id: `file-artifact:${payload.filePath}`,
          kind:
            payload.artifactKind === "delimited-table"
              ? "office-spreadsheet"
              : payload.artifactKind,
          title,
          tooltip: payload.filePath,
          metadata: {
            kind: "file-artifact",
            filePath: payload.filePath,
            artifactKind: payload.artifactKind,
          },
          render: () =>
            payload.artifactKind === "delimited-table"
              ? createElement(DelimitedTableTabContent, {
                  filePath: payload.filePath,
                  title,
                })
              : createElement(OfficeFileTabContent, {
                  filePath: payload.filePath,
                  title,
                  refreshToken: payload.createdAt,
                }),
        },
        payload,
        payload.filePath,
      );

    case "pdf":
      return indexInFiles(
        {
          id: `pdf:${payload.filePath}`,
          kind: "pdf",
          title,
          tooltip: payload.filePath,
          metadata: { kind: "pdf", filePath: payload.filePath },
          render: () =>
            createElement(PdfTabContent, {
              filePath: payload.filePath,
              ...(payload.title ? { title: payload.title } : {}),
            }),
        },
        payload,
        payload.filePath,
      );

    case "folder":
      return {
        id: `folder:${payload.filePath}`,
        kind: "folder",
        title,
        tooltip: payload.filePath,
        metadata: { kind: "folder", filePath: payload.filePath },
        render: () =>
          createElement(FolderTabContent, { folderPath: payload.filePath }),
      };

    case "trash":
      return {
        id: "trash:deferred-delete",
        kind: "trash",
        title,
        metadata: { kind: "trash", createdAt: payload.createdAt },
        render: () => createElement(TrashTabContent),
      };

    case "media": {
      if (payload.cloudDrivePath) {
        const item: GeneratedMediaItem = { id: idForMediaPayload(payload), asset: payload.asset, createdAt: payload.createdAt, ...(payload.prompt ? { prompt: payload.prompt } : {}) };
        return { id: item.id, kind: displayTabKindForPayload(payload), title: titleForMediaItem(item),
          render: () => createElement(MediaTabContent, { item }) };
      }
      const items = addGeneratedMediaItem(payload);
      const itemId = selectedIdForMediaPayload(payload);
      const item = items.find((entry) => entry.id === itemId)!;
      return rememberInFiles({
        id: item.id,
        kind: displayTabKindForPayload(payload),
        title: titleForMediaItem(item),
        ...(payload.madeBy ? { tooltip: payload.madeBy } : {}),
        metadata: {
          kind: "media",
          ...(payload.jobId ? { jobId: payload.jobId } : {}),
          ...(payload.madeBy ? { madeBy: payload.madeBy } : {}),
          ...(payload.prompt ? { prompt: payload.prompt } : {}),
        },
        render: () => createElement(MediaTabContent, { item }),
      });
    }
  }
};

export const payloadToTabSpec = (payload: DisplayTabPayload): DisplayTabSpec => {
  const spec = { ...localPayloadToTabSpec(payload), payload };
  if (!payload.cloudDrivePath) return spec;
  const path = payload.cloudDrivePath;
  const owner = payload.cloudDriveOwner;
  // A Drive folder lists what is in it, read from the Drive; there are no bytes to fetch first.
  if (payload.kind === "folder") {
    return {
      ...spec,
      id: owner ? `drive-folder:${owner}:${path}` : `drive-folder:${path}`,
      tooltip: path,
      render: () => createElement(FolderTabContent, { folderPath: path, drive: { owner: owner ?? null } }),
    };
  }
  const nativeDriveCanvas =
    !owner &&
    payload.kind === "canvas-html" &&
    /\.html?$/iu.test(path) &&
    typeof window !== "undefined" &&
    typeof window.desktop?.display?.canvasDriveUrl === "function";
  const cloudSpec = {
    ...spec,
    id: owner ? `drive:${owner}:${spec.id}` : `drive:${spec.id}`,
    // A chat upload's name as it was attached, without the upload's prefix ("1f0f19f4-").
    title: chatAttachmentDisplayName(path, spec.title),
    render: nativeDriveCanvas
      ? spec.render
      : () =>
          createElement(CloudFileSource, {
            path,
            owner,
            children: spec.render(),
            // The phone viewer's picture, drawn from a copy the phone keeps, while the file's version is asked for.
            fallback: spec.kind === "image" ? createElement(PhonePictureFallback, { drivePath: path, owner: owner ?? null }) : undefined,
          }),
  };
  // Keep the same slot as the original link when moving between files in a reply. In
  // particular, never list the hidden copy or the virtual live path as a second artifact.
  if (payload.replySourcePath && !owner) {
    if (isLinkedFilePath(payload.replySourcePath)) return cloudSpec;
    return { ...cloudSpec, id: spec.id.slice(0, spec.id.indexOf(":") + 1) + payload.replySourcePath };
  }
  recordArtifactFileEntry({ id: cloudSpec.id, kind: cloudSpec.kind, title: cloudSpec.title,
    filePath: path, createdAt: ("createdAt" in payload ? payload.createdAt : null) ?? Date.now(), payload });
  return rememberInFiles(cloudSpec);
};

const appTabSpec = (id: string): DisplayTabSpec => {
  const appId = cloudAppIdFromLocation(id) ?? id;
  return {
    id,
    kind: "app",
    title: cloudAppTitles.getSnapshot().titles[appId] || "Cloud app",
    render: () => createElement(CloudAppViewer, { appId }),
  };
};

const DRIVE_PREFETCH_MAX_BYTES = 32 * 1024 * 1024;

const prefetchPayload = (payload: DisplayTabPayload): void => {
  const drivePath = payload.cloudDrivePath;
  const owner = payload.cloudDriveOwner;
  switch (payload.kind) {
    case "canvas-html":
      if (drivePath) {
        // A paired computer's Drive file renders from its bytes, not the account's canvas URL.
        if (!owner) prefetchDriveCanvasUrl(drivePath);
      } else if (payload.driveBacked) prefetchDriveCanvasUrl(payload.filePath);
      else prefetchLocalCanvasUrl(payload.filePath);
      return;
    case "pdf":
      preloadPdfViewer();
      if (drivePath) prefetchDriveFile(drivePath, { readMaxBytes: DRIVE_PREFETCH_MAX_BYTES, owner });
      else {
        // Large local PDFs stream on-demand via PDFDataRangeTransport; only prefetch small PDFs into RAM.
        const stat = typeof window !== "undefined" ? window.desktop?.display?.statPath : undefined;
        if (typeof stat === "function") {
          void stat(payload.filePath).then(
            (info) => {
              if (info && info.kind === "file" && info.sizeBytes <= 2 * 1024 * 1024) {
                prefetchDisplayFileBytes(payload.filePath);
              }
            },
            () => undefined,
          );
        }
      }
      return;
    case "markdown":
      preloadMarkdownViewer();
      if (drivePath) prefetchDriveFile(drivePath, { readMaxBytes: MARKDOWN_PREVIEW_MAX_BYTES, owner });
      else prefetchDisplayFileBytes(payload.filePath, undefined, MARKDOWN_PREVIEW_MAX_BYTES);
      return;
    case "file-artifact":
      if (payload.artifactKind === "delimited-table") {
        if (drivePath) prefetchDriveFile(drivePath, { readMaxBytes: DELIMITED_PREVIEW_MAX_BYTES, owner });
        else prefetchDisplayFileBytes(payload.filePath, undefined, DELIMITED_PREVIEW_MAX_BYTES);
      }
      return;
    case "media":
      if (payload.asset.kind === "image") {
        const first = payload.asset.filePaths[0];
        if (drivePath) prefetchDriveFile(drivePath, { readMaxBytes: DRIVE_PREFETCH_MAX_BYTES, owner });
        else if (first) prefetchDisplayFileBytes(first);
      } else if (
        drivePath &&
        (payload.asset.kind === "video" || payload.asset.kind === "audio")
      ) {
        prefetchDriveFile(drivePath, { owner });
      }
      return;
    default:
      return;
  }
};

registerWorkspaceDisplayPayloadAdapter({
  appTabSpec,
  payloadToTabSpec,
  createSourceDiffTabSpec,
  prefetchPayload,
});
