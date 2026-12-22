import { isPublishedDocument } from "@/features/cloud/document-assets";
import { isLinkedFilePath } from "@stella/contracts/device-files";
import {
  CloudFileSource,
  prefetchDriveFile,
} from "@/features/cloud/CloudFileSource";
import { DriveLocalFirst, lookUpDriveLocalCopy } from "@/features/cloud/DriveLocalCopy";
import { prefetchDisplayFileBytes } from "@/shared/hooks/use-display-file-data";
import { MARKDOWN_PREVIEW_MAX_BYTES } from "./preview-parser";
import { DELIMITED_PREVIEW_MAX_BYTES } from "./parse-delimited-rows";

import { createElement } from "react";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { translateNow } from "@/shared/i18n";
import { uiState } from "@/platform/ui-state";
import type {
  DisplayPayload,
  DisplayTabPayload,
} from "@stella/contracts/desktop/display-payload";
import { getDisplayPayloadTitleText } from "@stella/contracts/desktop/display-payload";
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
import { isViewPath } from "@stella/views/paths";
import { readWindowViewTheme } from "../../theme";
import { readIndexedViewAlias } from "../../views/view-drive-access";
import { displayTabKindForPayload } from "@/features/workspace-display/payload-kind";
import {
  recordArtifactFileEntry,
  setFileEntries,
  type FileEntry,
} from "@/features/workspace-display/files-index";


export const createSourceDiffTabSpec = (): DisplayTabSpec => ({
  id: SOURCE_DIFF_TAB_ID,
  kind: "source-diff",
  title: translateNow("shell.display.diff.codeChanges"),
  tooltip: translateNow("shell.display.diff.recentChanges"),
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

const titleForMediaItem = (item: GeneratedMediaItem): string => {
  const filePath = filePathForMediaItem(item);
  if (filePath) return basename(filePath);
  return item.prompt?.trim() || translateNow("shell.display.media.textTitle");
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
  const title = getDisplayPayloadTitleText(payload, translateNow);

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
        // Keep the Drive identity even when DriveLocalFirst substituted a disk path.
        // The shared player chooses the local copy once, whichever control starts it.
        const asset = payload.asset.kind === "audio" ? { ...payload.asset, filePath: driveLinkTarget(payload.cloudDrivePath) } : payload.asset;
        const item: GeneratedMediaItem = { id: idForMediaPayload(payload), asset, createdAt: payload.createdAt };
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

/** The same payload naming this computer's copy of the Drive file (cloudDrivePath stays, so nothing is indexed twice). */
const localDrivePayload = (payload: DisplayTabPayload, drivePath: string, localPath: string): DisplayTabPayload => {
  const named = new Set([drivePath, `/${drivePath}`]);
  const swap = (value: string) => (named.has(value) ? localPath : value);
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        (key === "filePath" || key === "sourcePath") && typeof entry === "string"
          ? swap(entry)
          : key === "filePaths" && Array.isArray(entry)
            ? entry.map((item) => (typeof item === "string" ? swap(item) : item))
            : walk(entry),
      ]),
    );
  };
  return walk(payload) as DisplayTabPayload;
};

/** Office previews are made from a file on disk: an online-only one is downloaded first by the desktop. */
const needsFileOnDisk = (payload: DisplayTabPayload): boolean =>
  payload.kind === "office" || (payload.kind === "file-artifact" && payload.artifactKind !== "delimited-table");

export const payloadToTabSpec = (payload: DisplayTabPayload): DisplayTabSpec => {
  const spec = { ...localPayloadToTabSpec(payload), payload };
  if (!payload.cloudDrivePath) return spec;
  const path = payload.cloudDrivePath;
  const owner = payload.cloudDriveOwner;
  if (payload.kind === "folder") {
    return {
      ...spec,
      id: owner ? `drive-folder:${owner}:${path}` : `drive-folder:${path}`,
      tooltip: path,
      render: () => createElement(FolderTabContent, { folderPath: path, drive: { owner: owner ?? null } }),
    };
  }
  const nativeDriveCanvas =
    !owner && !isPublishedDocument(path) &&
    payload.kind === "canvas-html" &&
    /\.html?$/iu.test(path) &&
    typeof window !== "undefined" &&
    typeof window.desktop?.display?.canvasDriveUrl === "function";
  const cloudSpec = {
    ...spec,
    id: owner ? `drive:${owner}:${spec.id}` : `drive:${spec.id}`,
    render: nativeDriveCanvas
      ? spec.render
      : owner || payload.kind === "canvas-html" || isLinkedFilePath(path) || isPublishedDocument(path)
        ? () => createElement(CloudFileSource, { path, owner, children: spec.render() })
        : // This account's Drive file: from this computer's Drive folder when it is all here, else the cloud copy.
          () =>
            createElement(DriveLocalFirst, {
              drivePath: path,
              localAlways: needsFileOnDisk(payload),
              local: (localPath: string) => localPayloadToTabSpec(localDrivePayload(payload, path, localPath)).render(),
              cloud: (copy) => createElement(CloudFileSource, { path, onlineOnly: copy?.state === "online-only", children: spec.render() }),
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

const DRIVE_PREFETCH_MAX_BYTES = 32 * 1024 * 1024;

/** The cloud copy is fetched ahead only for a file this computer doesn't hold whole (its viewer reads the disk). */
const prefetchDriveCopy = (drivePath: string, options: Parameters<typeof prefetchDriveFile>[1]): void => {
  if (options?.owner) {
    prefetchDriveFile(drivePath, options);
    return;
  }
  void lookUpDriveLocalCopy(drivePath).then((copy) => {
    if (copy?.state !== "here") prefetchDriveFile(drivePath, options);
  });
};

const prefetchPayload = (payload: DisplayTabPayload): void => {
  const drivePath = payload.cloudDrivePath;
  const owner = payload.cloudDriveOwner;
  switch (payload.kind) {
    case "canvas-html":
      if (isViewPath(payload.filePath)) {
        const target = readIndexedViewAlias(payload.filePath)?.filePath ?? payload.filePath;
        const views = globalThis.stella?.views;
        if (views && !views.snapshot(target)) {
          const { dark, accent } = readWindowViewTheme();
          const release = views.subscribe(target, { dark, accent, platform: "desktop" }, () => undefined, { app: true, shown: false });
          release();
        }
        return;
      }
      if (drivePath) {
        if (!owner && !isPublishedDocument(drivePath)) prefetchDriveCanvasUrl(drivePath);
      } else if (payload.driveBacked) prefetchDriveCanvasUrl(payload.filePath);
      else prefetchLocalCanvasUrl(payload.filePath);
      return;
    case "pdf":
      preloadPdfViewer();
      if (drivePath) prefetchDriveCopy(drivePath, { readMaxBytes: DRIVE_PREFETCH_MAX_BYTES, owner });
      else {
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
      if (drivePath) prefetchDriveCopy(drivePath, { readMaxBytes: MARKDOWN_PREVIEW_MAX_BYTES, owner });
      else prefetchDisplayFileBytes(payload.filePath, undefined, MARKDOWN_PREVIEW_MAX_BYTES);
      return;
    case "file-artifact":
      if (payload.artifactKind === "delimited-table") {
        if (drivePath) prefetchDriveCopy(drivePath, { readMaxBytes: DELIMITED_PREVIEW_MAX_BYTES, owner });
        else prefetchDisplayFileBytes(payload.filePath, undefined, DELIMITED_PREVIEW_MAX_BYTES);
      }
      return;
    case "media":
      if (payload.asset.kind === "image") {
        const first = payload.asset.filePaths[0];
        if (drivePath) prefetchDriveCopy(drivePath, { readMaxBytes: DRIVE_PREFETCH_MAX_BYTES, owner });
        else if (first) prefetchDisplayFileBytes(first);
      } else if (
        drivePath &&
        (payload.asset.kind === "video" || payload.asset.kind === "audio")
      ) {
        prefetchDriveCopy(drivePath, { owner });
      }
      return;
    default:
      return;
  }
};

registerWorkspaceDisplayPayloadAdapter({
  payloadToTabSpec,
  createSourceDiffTabSpec,
  prefetchPayload,
});
