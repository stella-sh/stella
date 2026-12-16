import { useEffect, useState } from "react";
import { cloudWorldDriveName, isCloudWorkspacePath } from "@stella/contracts/cloud-world-paths";
import { isLinkedFilePath } from "@stella/contracts/device-files";
import { openLocalPathOrExplain, showOpenPathError } from "@/features/chat/lib/open-local-path";
import { driveFileLink } from "@/features/cloud/CloudFileSource";
import { locateReplyFile } from "@/features/cloud/device-file-copy";
import { cloudDriveEntry } from "@/features/workspace-display/derive-conversation-files";
import { DOCKED, fileViewer } from "@/features/workspace-display/file-viewer-store";
import { openDisplayPayloadTab, showInViewer } from "@/features/workspace-display/open-payload";
import { displayTabs } from "@/features/workspace-display/tab-store";
import { Button, useRetainedSurfaceActive } from "@/kit";
import { readBackendAccountEpoch } from "@/platform/backend/backend-client";
import { translateNow, useT } from "@/shared/i18n";
import { fontSize, useTokens } from "@/theme";

// Same predicate as ViewTabContent, without importing the entire View renderer during chat boot.
const isViewFile = (filePath: string): boolean => /\.view\.(tsx|ts|jsx|js)$/iu.test(filePath);

// A reply can arrive before its publisher has finished recording the file. Keep a real viewer
// open while looking it up; never replay a tap after the user closed it or switched accounts.
function FindingFile({ id, path, epoch }: { id: string; path: string; epoch: number }) {
  const t = useT();
  const tokens = useTokens();
  const active = useRetainedSurfaceActive();
  const [attempt, retry] = useState(0);
  const [failed, setFailed] = useState<"offline" | "unavailable" | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    const current = () => live && epoch === readBackendAccountEpoch() && fileViewer.surfaceOf(id) !== null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setFailed(null);
    const find = async (pass: number): Promise<void> => {
      if (!current()) return;
      try {
        const location = isLinkedFilePath(path)
          ? { path, drivePath: null }
          : await locateReplyFile(path);
        if (!current()) return;
        if (!location?.path && pass < 3) {
          timer = setTimeout(() => void find(pass + 1), 500 * 2 ** pass);
          return;
        }
        if (!location?.path) return setFailed(location ? "offline" : "unavailable");
        const drivePath = location.path;
        // Prime the same grant the Drive player/reader uses, including for files with no preview.
        const file = await driveFileLink(drivePath, null, { fresh: !location.drivePath });
        if (!current()) return;
        const surface = fileViewer.surfaceOf(id)!;
        const entry = cloudDriveEntry({ name: cloudWorldDriveName(drivePath), path: drivePath, sizeBytes: file.sizeBytes, contentType: file.contentType }, Date.now());
        const next = openDisplayPayloadTab({ ...entry.payload, cloudDrivePath: drivePath, replySourcePath: path }, { activate: surface === DOCKED });
        if (surface !== DOCKED) fileViewer.show(surface, next);
        displayTabs.closeTab(id);
      } catch (error) {
        const offline = error instanceof Error && "reason" in error && error.reason === "linked_file_offline";
        if (current()) setFailed(offline ? "offline" : "unavailable");
      }
    };
    void find(0);
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [active, attempt, epoch, id, path]);
  return (
    <col grow={1} w="full" center px={24} gap={12}>
      <text textAlign="center" size={fontSize.base} color={tokens.c.textBase}>
        {failed === "offline" ? t("cloudDrive.file.peerOffline") : failed ? t("deviceFiles.couldntOpen", { name: path.split(/[\\/]/).pop() || path }) : t("common.loading")}
      </text>
      {failed ? <Button size="large" variant="secondary" onPress={() => retry((n) => n + 1)}>{t("common.tryAgain")}</Button> : null}
    </col>
  );
}

/** Only this account's reply links use its locator. A paired chat belongs to the peer, and a
 * workspace path never names a file on the device that happens to be reading the reply. */
export const openReplyFile = async (path: string, peer?: string | null): Promise<void> => {
  const epoch = readBackendAccountEpoch();
  const saved = (globalThis as { __stellaMediaOutputs?: { resolve(path: string): string | null } }).__stellaMediaOutputs?.resolve(path);
  if (saved) return openLocalPathOrExplain(path);
  if (isViewFile(path) && !isLinkedFilePath(path)) return openLocalPathOrExplain(path);
  if (peer) {
    if (window.desktop?.display?.readFile) return openLocalPathOrExplain(path);
    return showOpenPathError(translateNow("cloudDrive.file.peerOffline"));
  }
  if (!isLinkedFilePath(path) && !isCloudWorkspacePath(path)) {
    const stat = await window.desktop?.display?.statPath?.(path).catch(() => null);
    if (epoch !== readBackendAccountEpoch()) return;
    if (stat && (!stat.deviceName || stat.deviceId || stat.kind === "directory")) return openLocalPathOrExplain(path);
  }
  const id = `reply-file:${epoch}:${path}`;
  displayTabs.openTab({
    id,
    kind: "download",
    title: path.split(/[\\/]/).pop() || path,
    render: () => <FindingFile key={id} id={id} path={path} epoch={epoch} />,
  }, { openPanel: displayTabs.getLayoutSnapshot().panelOpen });
  showInViewer(id);
};
