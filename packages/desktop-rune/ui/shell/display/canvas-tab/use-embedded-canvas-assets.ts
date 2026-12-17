import { useEffect, useState } from "react";
import { embedRelativeHtmlAssets, relativeHtmlAssetPaths } from "@stella/contracts/html-relative-assets";
import { readDeviceFileCopy } from "@/features/cloud/device-file-copy";
import { readDriveFile } from "@/features/cloud/CloudFileSource";
import { documentAssets, type DocumentAssets } from "@/features/cloud/document-assets";
import { createDocumentMedia, type DocumentMedia } from "./document-media";
import { bytesToBase64 } from "@/host/base64";
import type { DisplayFileSource } from "@/shared/hooks/display-file-source";


const MAX_ASSET_BYTES = 16 * 1024 * 1024;
const decoder = new TextDecoder("utf-8");

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
};

const MEDIA_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
};

const assetTypeFor = (
  filePath: string,
  reported: string,
  kind: "image" | "media",
) => {
  const prefixes = kind === "image" ? ["image/"] : ["video/", "audio/"];
  if (prefixes.some((prefix) => reported.startsWith(prefix))) return reported;
  const extension = /\.([a-z0-9]+)$/iu.exec(filePath)?.[1]?.toLowerCase() ?? "";
  return (kind === "image" ? IMAGE_TYPES : MEDIA_TYPES)[extension] ?? null;
};

const dataUrlOf = async (bytes: Uint8Array, type: string) => `data:${type};base64,${bytesToBase64(bytes)}`;

const embedFromDeviceCopies = (
  html: string,
  documentPath: string,
  signal: AbortSignal,
) =>
  embedRelativeHtmlAssets(
    html,
    documentPath,
    async ({ path, kind }) => {
      const copy = await readDeviceFileCopy(path, MAX_ASSET_BYTES);
      if (!copy || copy.truncated || signal.aborted) return null;
      if (kind === "text") return decoder.decode(copy.bytes);
      const type = assetTypeFor(path, copy.mimeType, kind);
      return type ? await dataUrlOf(copy.bytes, type) : null;
    },
    signal,
  );

const embedFromReader = (
  read: DisplayFileSource["read"],
  html: string,
  documentPath: string,
  signal: AbortSignal,
) =>
  embedRelativeHtmlAssets(
    html,
    documentPath,
    async ({ path, kind }) => {
      const copy = await read(path, MAX_ASSET_BYTES).catch(() => null);
      if (!copy || copy.truncated || signal.aborted) return null;
      if (kind === "text") return decoder.decode(copy.bytes);
      const type = assetTypeFor(path, copy.mimeType, kind);
      return type ? await dataUrlOf(copy.bytes, type) : null;
    },
    signal,
  );

export const embedCanvasAssetsForShare = async (
  html: string,
  documentPath: string,
  read: (path: string, maxBytes: number) => Promise<{ bytes: Uint8Array; mimeType: string; truncated?: boolean } | null>,
): Promise<{ html: string; unread: string[] }> => {
  const wanted = relativeHtmlAssetPaths(html, documentPath);
  if (wanted.length === 0) return { html, unread: [] };
  const included = new Set<string>();
  const embedded = await embedRelativeHtmlAssets(html, documentPath, async ({ path, kind }) => {
    const copy = await read(path, MAX_ASSET_BYTES).catch(() => null);
    if (!copy || copy.truncated) return null;
    const type = kind === "text" ? null : assetTypeFor(path, copy.mimeType, kind);
    if (kind !== "text" && !type) return null;
    const content = type ? await dataUrlOf(copy.bytes, type) : decoder.decode(copy.bytes);
    included.add(path);
    return content;
  });
  return { html: embedded, unread: wanted.filter((path) => !included.has(path)) };
};

export type EmbeddedCanvasAssetSource = "device" | "drive" | Pick<DisplayFileSource, "read" | "publishedDocument">;

type EmbeddedPage = { html: string; media?: DocumentMedia; assets?: DocumentAssets };

const embedOwnerPage = async (
  html: string, path: string, published: boolean, media: DocumentMedia, signal: AbortSignal,
): Promise<EmbeddedPage> => {
  const assets = published ? await documentAssets(path, html, signal) : null;
  if (published && !assets) return { html };
  const embedded = await embedRelativeHtmlAssets(html, assets?.documentPath ?? path, async ({ path: source, kind }) => {
    const target = assets ? await assets.asset(source) : source.replace(/^\/+/, "");
    if (!target || signal.aborted) return null;
    const font = /\.(woff2?|ttf|otf)$/iu.exec(source)?.[1]?.toLowerCase();
    if (!font && kind !== "text") return media.url(target);
    // Don't let e.g. a script tag read the bytes of an image (or a PDF).
    if (!font && !/\.(?:css|m?js)$/iu.test(source)) return null;
    const copy = await readDriveFile(target, MAX_ASSET_BYTES);
    if (copy.truncated || signal.aborted) return null;
    return font ? dataUrlOf(copy.bytes, `font/${font}`) : decoder.decode(copy.bytes);
  }, signal);
  return { html: embedded, media, ...(assets ? { assets } : {}) };
};

export const useEmbeddedCanvasAssets = (
  html: string,
  documentPath: string,
  source: EmbeddedCanvasAssetSource | null,
): EmbeddedPage & { loading: boolean } => {
  const [embedded, setEmbedded] = useState<{
    source: EmbeddedCanvasAssetSource;
    documentPath: string;
    original: string;
    page: EmbeddedPage;
  } | null>(null);
  useEffect(() => {
    if (!source || !html) return;
    const controller = new AbortController();
    const { signal } = controller;
    const published = typeof source === "object" ? source.publishedDocument : undefined;
    const media = published || source === "drive" ? createDocumentMedia() : null;
    const settle = (page: EmbeddedPage) => {
      if (!signal.aborted) setEmbedded({ source, documentPath, original: html, page });
    };
    const embed = async (): Promise<EmbeddedPage> => {
      if (media) return embedOwnerPage(html, published ?? documentPath, !!published, media, signal);
      if (typeof source === "object") return { html: await embedFromReader(source.read, html, documentPath, signal) };
      return { html: await embedFromDeviceCopies(html, documentPath, signal) };
    };
    void embed().then(settle, () => settle({ html }));
    return () => { controller.abort(); media?.dispose(); };
  }, [html, documentPath, source]);
  if (!source || !html) return { html, loading: false };
  return embedded?.source === source && embedded.documentPath === documentPath && embedded.original === html
    ? { ...embedded.page, loading: false }
    : { html: "", loading: true };
};
