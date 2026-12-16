import { useCallback, useContext, useEffect, useState } from "react";
import { DisplayFileSourceContext, type DisplayFileSource } from "@/shared/hooks/display-file-source";
import { onPhone, phoneViewerPictures, useViewerInsets, type PhonePictureRef } from "../../phone";

/**
 * The phone viewer's Drive pictures, drawn from files on the phone (packages/mobile-rune
 * ui/phone/viewer-pictures.ts) instead of bytes held in JS: every slot that shows a picture (the
 * page, the page sliding in beside it, the one a turn leaves) names the same file, so the engine
 * decodes it once and a page that takes over from another draws on its first frame. A picture the
 * phone already has opens at once; one on its way shows a copy the phone keeps of the same file (a
 * chat card's, the Files tab's tile) meanwhile, never an empty black stage.
 */

/** What the engine decodes from a file: anything else goes the way of the file's bytes. */
const DRAWN = /\.(jpe?g|png|gif|webp)$/iu;

const refOf = (source: DisplayFileSource | null, filePath: string): PhonePictureRef | null => {
  if (!source?.drivePath || !DRAWN.test(source.drivePath)) return null;
  // Only the document itself (not a picture in a folder beside a page).
  const requested = filePath.replace(/^\/+/u, "");
  if (requested !== source.drivePath.replace(/^\/+/u, "")) return null;
  // No version: the Drive didn't answer (offline, its computer away); only a copy on the phone can show.
  return { drivePath: source.drivePath, owner: source.driveOwner ?? null, version: source.driveVersion ?? null };
};

export type PhonePicture = {
  /** The file to draw: the picture, or a copy kept from elsewhere while it comes; null with nothing to show yet. */
  src: string | null;
  state: "here" | "arriving" | "failed" | "unreadable";
  retry: () => void;
  /** A copy a Files tile or chat card drew, already decoded small: drawn under a picture just opened until its own decode lands. */
  drawn: string | null;
};

type Fetched = { key: string; attempt: number; path: string | null; state: "arriving" | "here" | "failed" | "unreadable" };

/**
 * A Drive picture as a file on the phone, or null where that doesn't apply (not the phone, not a
 * Drive picture the engine decodes, no account): the caller reads the file's bytes as before.
 * `wanted: false` only answers what is already on the phone.
 */
export function usePhonePicture(filePath: string, wanted = true): PhonePicture | null {
  const source = useContext(DisplayFileSourceContext);
  const pictures = onPhone() ? phoneViewerPictures() : null;
  const ref = pictures?.enabled() ? refOf(source, filePath) : null;
  const key = ref ? `${ref.owner ?? ""}\u0000${ref.drivePath}\u0000${ref.version}` : "";
  const [fetched, setFetched] = useState<Fetched>({ key: "", attempt: 0, path: null, state: "arriving" });
  const attempt = fetched.key === key ? fetched.attempt : 0;
  const known = ref && pictures ? pictures.peek(ref) : null;
  useEffect(() => {
    if (!ref?.version || !pictures || !source || known || !wanted) return;
    let live = true;
    pictures.fetch(ref, () => source.read(filePath)).then(
      (path) => {
        if (live) setFetched({ key, attempt, path, state: path ? "here" : "unreadable" });
      },
      () => {
        if (live) setFetched({ key, attempt, path: null, state: "failed" });
      },
    );
    return () => {
      live = false;
    };
    // `ref` and `source` are named by `key` (whose Drive, the path and the version).
  }, [key, attempt, known, wanted, filePath]);
  const retry = useCallback(() => setFetched((was) => ({ key, attempt: (was.key === key ? was.attempt : 0) + 1, path: null, state: "arriving" })), [key]);
  if (!ref || !pictures) return null;
  const drawn = pictures.drawnCopy(ref);
  if (known) return { src: known, state: "here", retry, drawn };
  const placeholder = pictures.placeholder(ref);
  // Without its version the newest copy the phone keeps is what there is; with none, the file's bytes are asked for as before.
  if (!ref.version) return placeholder ? { src: placeholder, state: "here", retry, drawn } : null;
  if (fetched.key === key && fetched.attempt === attempt && fetched.state !== "arriving") {
    return { src: fetched.path ?? placeholder, state: fetched.path ? "here" : fetched.state, retry, drawn };
  }
  return { src: placeholder, state: "arriving", retry, drawn };
}

/** A copy of a Drive picture the phone keeps (any version), for while its version is still being asked for. */
export function phonePicturePlaceholder(drivePath: string, owner: string | null | undefined): string | null {
  if (!onPhone() || !DRAWN.test(drivePath)) return null;
  const pictures = phoneViewerPictures();
  return pictures?.enabled() ? pictures.placeholder({ drivePath, owner: owner ?? null, version: null }) : null;
}

/**
 * Where the viewer's picture goes, as `ImageView` and `PhoneImageFrame` lay it out at its fit,
 * drawn from `src`: the phone viewer's picture before its Drive file has answered with its version.
 */
export function PhonePictureStage({ src, drawn = null }: { src: string; drawn?: string | null }) {
  const insets = useViewerInsets();
  const under = useSwapUnderlay(src, drawn !== src ? drawn : null);
  return (
    <col grow={1} minH={0} w="full" align="center" pt={insets.safeTop + 6} pb={insets.mediaBottom}>
      <box grow={1} minH={0} w="full" clip={0} center>
        {under ? <image src={under} fit="contain" absolute={STAGE_FILL} w={448} minW="full" maxW="full" h="full" radius={0} /> : null}
        <image src={src} fit="contain" w={448} minW="full" h="full" maxW="full" maxH="full" selfAlign="center" radius={0} />
      </box>
    </col>
  );
}

/** A Drive picture's placeholder stage for `CloudFileSource`'s `fallback`, on the phone; nothing elsewhere. */
export function PhonePictureFallback({ drivePath, owner }: { drivePath: string; owner?: string | null }) {
  const src = phonePicturePlaceholder(drivePath, owner);
  const pictures = onPhone() ? phoneViewerPictures() : null;
  const drawn = pictures?.enabled() && DRAWN.test(drivePath) ? pictures.drawnCopy({ drivePath, owner: owner ?? null, version: null }) : null;
  const shown = src ?? drawn;
  return shown ? <PhonePictureStage src={shown} drawn={drawn} /> : null;
}

const STAGE_FILL = { left: 0, top: 0, right: 0, bottom: 0 } as const;
/** How long a picture just replaced keeps drawing under its successor: the successor's decode lands well within it. */
const SWAP_UNDERLAY_MS = 1_000;

/**
 * The picture `src` replaced a moment ago, to draw under it: the engine draws a newly named file
 * only once it has decoded it, so the copy shown meanwhile stays under it instead of a black frame.
 */
export function useSwapUnderlay(src: string | null, first: string | null = null): string | null {
  const [state, setState] = useState<{ src: string | null; under: string | null }>({ src, under: first });
  let current = state;
  if (state.src !== src) {
    current = { src, under: state.src };
    setState(current);
  }
  const under = current.under;
  useEffect(() => {
    if (!under) return;
    const timer = setTimeout(() => setState((was) => (was.under === under ? { ...was, under: null } : was)), SWAP_UNDERLAY_MS);
    return () => clearTimeout(timer);
  }, [under]);
  return under && under !== src ? under : null;
}