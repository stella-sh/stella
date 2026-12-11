import { GESTURE_MS } from "@stella/views/call-policy";
import { viewDriveTargetPath } from "@stella/views/links";

/**
 * Drive files for one HTML view's page (`stella://drive/<path>`): pressed links open only where the frame was given
 * `openDrive` (the owner's own surfaces, and not for a View taken from a shared link), only from this account's Drive,
 * and only paths `viewDriveTargetPath` accepts. The phone gives pages no Drive pictures.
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
    /**
     * A link the page can load for its `<img src="stella://drive/<picture>">`: none on the phone. A page must never hold a
     * Drive link it could read back and send anywhere, and the phone has no per-frame picture links (desktop's
     * stella-view-picture), so HTML Views here show no Drive pictures.
     */
    async pictureUrl(_src: unknown): Promise<string | null> {
      return null;
    },
  };
}
