import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import type { CanvasLink } from "@stella/contracts/canvas-links";
import { openConversationFile } from "@/features/cloud/use-cloud-drive-open";
import { openCloudAppPanel } from "@/features/cloud/open-cloud-app-panel";
import { openLocalPathOrExplain } from "@/features/chat/lib/open-local-path";
import { openWebLink } from "@/features/chat/lib/stella-web-links";
import { driveLinkEntry } from "@/features/workspace-display/derive-conversation-files";

/**
 * `owner`: the page is in a paired computer's own Drive (its chat). Its Drive links name that
 * computer's files, opened from there; a path on its device names that computer's disk, which this
 * device can't open as such, so it opens nothing rather than whatever this device has at that path.
 */
export const openCanvasLink = (link: CanvasLink, owner: string | null = null): void => {
  switch (link.kind) {
    case "web":
      openWebLink(link.url);
      return;
    case "external":
      if (window.desktop?.system?.openExternal) {
        window.desktop.system.openExternal(link.url);
      } else {
        window.open(link.url, "_blank", "noopener,noreferrer");
      }
      return;
    case "drive": {
      // A page's Drive link opens as the file or folder the Drive has there.
      const entry = driveLinkEntry(driveLinkTarget(link.path), Date.now(), owner);
      if (entry) void openConversationFile(entry);
      return;
    }
    case "device":
      if (owner) return;
      openLocalPathOrExplain(link.path, { fromDocument: true });
      return;
    case "app":
      openCloudAppPanel({ appId: link.slug });
      return;
    case "fragment":
    case "blocked":
      return;
  }
};
