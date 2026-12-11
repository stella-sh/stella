import { cloudWorldDriveName } from "@stella/contracts/cloud-world-paths";
import { openConversationFile } from "@/features/cloud/use-cloud-drive-open";
import { cloudDriveEntry } from "@/features/workspace-display/derive-conversation-files";

// A view's `stella://drive/<path>` link, pressed in the owner's own Stella: the Drive file opens in
// Stella's file preview, the same way a Drive link in chat does. `drivePath` is the path
// `viewDriveHrefPath` already decoded and checked, used as it is (never decoded again). `owner` is
// the remote conversation whose Drive it is (an inline view in a conversation another computer
// hosts), or null for this account's own Drive. Public share pages never get this, so their Drive
// links aren't links.
export const viewDriveOpener = (owner: string | null = null) => (drivePath: string): void => {
  const entry = cloudDriveEntry(
    { path: drivePath, name: cloudWorldDriveName(drivePath), sizeBytes: 0, contentType: "application/octet-stream", kind: "link" },
    Date.now(),
    owner,
  );
  void openConversationFile(entry);
};

export const openOwnViewDriveLink = viewDriveOpener(null);
