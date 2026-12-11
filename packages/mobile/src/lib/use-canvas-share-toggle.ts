import { useCallback, useEffect, useMemo, useState } from "react";
import * as Clipboard from "expo-clipboard";
import {
  SHARE_CANVAS_PATTERN,
  SHARE_MAX_HTML_BYTES,
  shareDocumentId,
  type ShareLink,
} from "@stella/contracts/backend/shares";
import { getBackendClient } from "./backend";

const HTML_TOOL_CANVAS = /[\\/]outputs[\\/]html[\\/]([^\\/]+)\.html$/u;

/**
 * The page a canvas's link is kept for: an account Drive page by its full path, or the html tool's
 * canvas by its slug. Never a file's name alone, which another page can share; any other page
 * (a computer's file, a paired computer's Drive page) can't be named here, so it isn't shared.
 */
export const canvasShareDocumentFor = (canvas: {
  filePath: string;
  slug?: string;
  driveBacked?: boolean;
  cloudDriveOwner?: string;
}): string | null => {
  if (canvas.cloudDriveOwner) return null;
  if (canvas.driveBacked) return shareDocumentId({ kind: "drive", path: canvas.filePath });
  const slug = canvas.slug;
  return slug && SHARE_CANVAS_PATTERN.test(slug) && HTML_TOOL_CANVAS.exec(canvas.filePath)?.[1] === slug
    ? shareDocumentId({ kind: "canvas", slug })
    : null;
};

class CanvasTooLargeError extends Error {}

const megabytes = (bytes: number): string => {
  const value = bytes / (1024 * 1024);
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} MB`;
};

export const canvasShareFailureReason = (error: unknown): string | undefined => {
  if (error instanceof CanvasTooLargeError) return error.message;
  const code =
    error && typeof error === "object" && "code" in error ? error.code : null;
  return (code === "BAD_REQUEST" || code === "NOT_FOUND") && error instanceof Error
    ? error.message
    : undefined;
};

export type CanvasShareToggle = {
  isPublic: boolean;
  busy: boolean;
  toggle: () => Promise<boolean>;
};

const checkedShareHtml = (html: string): string => {
  const bytes = new TextEncoder().encode(html).byteLength;
  if (bytes > SHARE_MAX_HTML_BYTES) {
    throw new CanvasTooLargeError(
      `This canvas is ${megabytes(bytes)}; a public link can hold up to ${megabytes(SHARE_MAX_HTML_BYTES)}.`,
    );
  }
  return html;
};

export function useCanvasShareToggle(
  document: string | null,
  html: string | null,
  title: string | undefined,
  drivePath: string | null = null,
): CanvasShareToggle | null {
  const [link, setLink] = useState<ShareLink | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setLink(null);
    if (!document) return;
    try {
      return getBackendClient().watch(
        "shares.document",
        { document },
        (value) => setLink(value),
        () => setLink(null),
      );
    } catch {
      return undefined;
    }
  }, [document]);
  const isPublic = link?.visibility === "public";
  const toggle = useCallback(async (): Promise<boolean> => {
    if (!document) return false;
    setBusy(true);
    try {
      const client = getBackendClient();
      if (isPublic && link) {
        const saved = await client.call("shares.setVisibility", {
          slug: link.slug,
          visibility: "private",
          document,
        });
        setLink({ ...link, visibility: saved.visibility });
        return false;
      }
      const saved = link
        ? await client.call("shares.setVisibility", {
            slug: link.slug,
            visibility: "public",
            document,
          })
        : drivePath && /\.html?$/iu.test(drivePath)
          ? await client.call("shares.saveDriveDocument", {
              document,
              path: drivePath,
              ...(title ? { title: title.slice(0, 300) } : {}),
              visibility: "public",
            })
          : html
            ? await client.call("shares.save", {
                document,
                html: checkedShareHtml(html),
                ...(title ? { title: title.slice(0, 300) } : {}),
                visibility: "public",
              })
            : null;
      if (!saved) return false;
      setLink({
        slug: saved.slug,
        url: saved.url,
        title: link?.title ?? title ?? null,
        createdAt: link?.createdAt ?? Date.now(),
        expiresAt: saved.expiresAt,
        visibility: saved.visibility,
        document,
      });
      await Clipboard.setStringAsync(saved.url);
      return true;
    } finally {
      setBusy(false);
    }
  }, [document, drivePath, html, isPublic, link, title]);
  return useMemo(
    () => (document ? { isPublic, busy, toggle } : null),
    [busy, document, isPublic, toggle],
  );
}
