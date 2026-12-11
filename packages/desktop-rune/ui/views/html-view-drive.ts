import { GESTURE_MS } from "@stella/views/call-policy";
import { viewDrivePicturePath, viewDriveTargetPath } from "@stella/views/links";
import { viewDriveUrls } from "./view-drive";

/**
 * Drive files for one HTML view's page (`stella://drive/<path>`), with TSX views' rules: they open and load only where the
 * frame was given `openDrive` (the owner's own surfaces; a shared page has none, so its links do nothing and its
 * pictures are never fetched), only from this account's Drive, and only paths `viewDriveHrefPath` accepts.
 */
export function htmlViewDrive(openDrive: () => ((drivePath: string) => void) | undefined) {
  let pressAt: number | null = null;
  return {
    /** The person pressed something in the page (a press the renderer saw, never the page's word). */
    pressed(): void {
      pressAt = performance.now();
    },
    /** A pressed link or `stella.openDrive`: one file per press, within {@link GESTURE_MS} of it. */
    open(target: unknown): void {
      const open = openDrive();
      if (!open) throw new Error("Drive files open only in your own Stella");
      const path = viewDriveTargetPath(target);
      if (!path) throw new Error("openDrive takes a Drive file: stella://drive/<path>, or its path inside Drive (no \"..\", \".\" or empty parts)");
      if (pressAt === null || performance.now() - pressAt > GESTURE_MS) throw new Error("openDrive works only right after the user presses something in the view");
      pressAt = null;
      open(path);
    },
    /** A link the page can load for its `<img src="stella://drive/<picture>">`, or null where it gets none. */
    async pictureUrl(src: unknown): Promise<string | null> {
      if (!openDrive()) return null;
      const path = viewDrivePicturePath(src);
      return path ? viewDriveUrls.resolve(path) : null;
    },
  };
}
