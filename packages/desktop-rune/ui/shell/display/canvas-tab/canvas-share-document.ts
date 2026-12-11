import { useEffect, useState } from "react";
import { SHARE_CANVAS_PATTERN, shareDocumentId } from "@stella/contracts/backend/shares";
import { parseRemoteConversationId } from "@stella/contracts/p2p";
import { getDeviceIdOrNull } from "@/platform/desktop/device-id";
import type { DisplayFileSource } from "@/shared/hooks/display-file-source";
import type { CanvasHtmlItem } from "./canvas-items";

const HTML_TOOL_CANVAS = /[\\/]outputs[\\/]html[\\/]([^\\/]+)\.html$/u;

export const canvasShareDocument = (
  item: CanvasHtmlItem,
  source: DisplayFileSource | null,
  deviceId: string | null,
): string | null => {
  const owner = source?.driveOwner ?? item.driveOwner;
  if (owner) {
    const computer = parseRemoteConversationId(owner)?.tag;
    const path = source?.driveOwner === owner ? source.drivePath : item.cloudDrivePath;
    return computer && path ? shareDocumentId({ kind: "peer", computer, path }) : null;
  }
  const drivePath = item.cloudDrivePath ?? source?.drivePath ?? (item.driveBacked ? item.filePath : null);
  if (drivePath) return shareDocumentId({ kind: "drive", path: drivePath });
  const slug = item.slug;
  if (slug && SHARE_CANVAS_PATTERN.test(slug) && HTML_TOOL_CANVAS.exec(item.filePath)?.[1] === slug) {
    return shareDocumentId({ kind: "canvas", slug });
  }
  return deviceId ? shareDocumentId({ kind: "local", device: deviceId, path: item.filePath }) : null;
};

let knownDeviceId: string | null = null;

export const useCanvasShareDocument = (item: CanvasHtmlItem, source: DisplayFileSource | null): string | null | undefined => {
  const [deviceId, setDeviceId] = useState<string | null | undefined>(knownDeviceId ?? undefined);
  useEffect(() => {
    if (deviceId !== undefined) return;
    let live = true;
    void getDeviceIdOrNull().then((id) => {
      knownDeviceId = id;
      if (live) setDeviceId(id);
    });
    return () => {
      live = false;
    };
  }, [deviceId]);
  const named = canvasShareDocument(item, source, null);
  if (named || item.driveOwner || source?.driveOwner) return named;
  return deviceId === undefined ? undefined : canvasShareDocument(item, source, deviceId);
};
