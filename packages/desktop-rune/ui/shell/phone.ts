import { createContext, useCallback, useContext, useSyncExternalStore } from "react";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";

/** Whether this UI runs as the phone app (packages/mobile-rune sets `stella.phone` before the UI loads). */
export const onPhone = (): boolean => Boolean((globalThis as { stella?: { phone?: unknown } }).stella?.phone);

// The 1.2.0 renderer can miss image pages added after a small redraw first bound its
// textures. This affects sprite sheets and thumbnails first revealed by scrolling.
// Opacity just below 1 puts the group on its own layer, which binds the images it uses.
// Rune aa2af4ebd refreshes those bindings natively; don't add a layer on fixed engines.
const engineFeatures = typeof process === "undefined" ? [] : (process.env?.STELLA_RUNE_ENGINE_FEATURES ?? "").split(/[\s,]+/u);
export const PHONE_ATLAS_LAYER_OPACITY = engineFeatures.includes("subtarget-atlas-updates") ? 1 : 0.999;

/**
 * Tells the phone's lag recorder (`LagRecorder.swift`) that the next `seconds` are a send, a
 * fullscreen viewer opening or closing, or a sheet, so their frames are measured apart. A no-op
 * anywhere without it.
 */
export const notePhoneMoment = (kind: "send" | "viewer" | "sheet", seconds: number) => {
  (globalThis as { __native?: { lagMark?: (kind: string, seconds: number) => void } }).__native?.lagMark?.(kind, seconds);
};

// Whether a phone page covers the chat whole (the Schedule, Apps and Files tabs are opaque over
// it): the chat then isn't drawn, glass and all, though it stays mounted and keeps its place.
let chatCovered = false;
const coveredListeners = new Set<() => void>();
export function setChatCovered(next: boolean) {
  if (chatCovered === next) return;
  chatCovered = next;
  for (const listener of coveredListeners) listener();
}
export const subscribeChatCovered = (listener: () => void) => {
  coveredListeners.add(listener);
  return () => {
    coveredListeners.delete(listener);
  };
};
export const isChatCovered = () => chatCovered;

// Whether the phone's full-bleed viewer covers the screen and holds still (open and landed, not
// being pulled down or springing back). It is opaque, so what lies under it then isn't drawn: the
// chat's messages or a tab page, and the top bar with its glass, which otherwise cost every frame
// of a scroll inside the viewer as much as they do on their own (the chat's composer stays: it
// draws over the viewer). Read with the viewer's own open state, so closing it shows what is under
// it in the same commit.
let viewerCovers = false;
const viewerCoversListeners = new Set<() => void>();
export function setPhoneViewerCovers(next: boolean) {
  if (viewerCovers === next) return;
  viewerCovers = next;
  for (const listener of viewerCoversListeners) listener();
}
const subscribeViewerCovers = (listener: () => void) => {
  viewerCoversListeners.add(listener);
  const off = fileViewer.subscribe(listener);
  return () => {
    viewerCoversListeners.delete(listener);
    off();
  };
};
// The photo lightbox covers the screen the same way once it has faded in and holds still (black,
// edge to edge, over a chat's photo or a View's image): what is under it isn't drawn either until a
// pull shows it. Held by each lightbox up, so one closing over another leaves it covered.
let lightboxCovers = 0;
export function holdPhoneLightboxCovers(): () => void {
  lightboxCovers += 1;
  for (const listener of viewerCoversListeners) listener();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    lightboxCovers -= 1;
    for (const listener of viewerCoversListeners) listener();
  };
}
const readLightboxCovers = () => lightboxCovers > 0;
export const usePhoneLightboxCovers = (): boolean => useSyncExternalStore(subscribeViewerCovers, readLightboxCovers, readLightboxCovers);
const readViewerCovers = () => (viewerCovers && fileViewer.getSnapshot().fileId !== null) || lightboxCovers > 0;
export const usePhoneViewerCovers = (): boolean => useSyncExternalStore(subscribeViewerCovers, readViewerCovers, readViewerCovers);

// The phone's status bar and home-indicator safe insets, published by PhoneChrome for shared UI
// that spans the full screen (the full-bleed file viewer).
let safeTop = 0;
const safeTopListeners = new Set<() => void>();
export function setPhoneSafeTop(next: number) {
  if (Math.abs(safeTop - next) < 0.5) return;
  safeTop = next;
  for (const listener of safeTopListeners) listener();
}
const subscribeSafeTop = (listener: () => void) => {
  safeTopListeners.add(listener);
  return () => {
    safeTopListeners.delete(listener);
  };
};
const readSafeTop = () => safeTop;
export const usePhoneSafeTop = () => useSyncExternalStore(subscribeSafeTop, readSafeTop, readSafeTop);

let safeBottom = 0;
const safeBottomListeners = new Set<() => void>();
export function setPhoneSafeBottom(next: number) {
  if (Math.abs(safeBottom - next) < 0.5) return;
  safeBottom = next;
  for (const listener of safeBottomListeners) listener();
}
const subscribeSafeBottom = (listener: () => void) => {
  safeBottomListeners.add(listener);
  return () => {
    safeBottomListeners.delete(listener);
  };
};
const readSafeBottom = () => safeBottom;
export const usePhoneSafeBottom = () => useSyncExternalStore(subscribeSafeBottom, readSafeBottom, readSafeBottom);

/** Shared bottom-bar geometry so Chat, PhoneChrome, the full-bleed viewer and ViewScreen lock to the exact same Y. */
export const PHONE_BOTTOM_BAR_ROW = 50;
export const phoneBottomBarPad = (safeBottom: number) => Math.max(safeBottom - 6, 4);
export const phoneBottomBarBase = (safeBottom: number) => PHONE_BOTTOM_BAR_ROW + phoneBottomBarPad(safeBottom);

/** Floating chrome scroll insets & media framing provided by the phone's full-bleed viewer (0 on desktop). */
export type ViewerInsets = {
  top: number;
  bottom: number;
  safeTop: number;
  /** Bottom clearance to the top of the resting 3-piece viewer row (for images/videos framed above chrome). */
  mediaBottom: number;
  /**
   * Where the keyboard starts to push the viewer's bottom chrome up (the tab bar's base, which the
   * chrome's `keyboard={{ lift }}` uses): content with a field of its own keeps `bottom` clear of
   * the chrome as it rides the keyboard with `phoneViewerKeyboardPad`.
   */
  keyboardBase: number;
};
const ZERO_VIEWER_INSETS: ViewerInsets = { top: 0, bottom: 0, safeTop: 0, mediaBottom: 0, keyboardBase: 0 };
export const ViewerInsetsContext = createContext<ViewerInsets>(ZERO_VIEWER_INSETS);
export const useViewerInsets = () => useContext(ViewerInsetsContext);

/**
 * The engine `keyboard` prop for a viewer page whose own text field has the keyboard: its bottom
 * padding stays `insets.bottom` with the keyboard down and grows with it, frame by frame, by as
 * much as the viewer's bottom chrome is lifted, so the page's scroll ends just above that chrome.
 */
export const phoneViewerKeyboardPad = (insets: ViewerInsets) => ({ pad: [insets.keyboardBase, insets.bottom - insets.keyboardBase] as [number, number] });

// The text field the phone's keyboard is for (its element `id`, undefined for one without) and
// whether the keyboard is up for it (Android's Back hides it with the field still focused), set by
// the phone (packages/mobile-rune ui/phone/keyboard-reveal.ts); null when no field is focused.
let focusedField: { id: string | undefined; keyboard: boolean } | null = null;
const fieldListeners = new Set<() => void>();
export function setPhoneFocusedField(next: { id: string | undefined; keyboard: boolean } | null) {
  if (focusedField === next || (focusedField && next && focusedField.id === next.id && focusedField.keyboard === next.keyboard)) return;
  focusedField = next;
  for (const listener of fieldListeners) listener();
}
const subscribeFocusedField = (listener: () => void) => {
  fieldListeners.add(listener);
  return () => {
    fieldListeners.delete(listener);
  };
};
const readFocusedField = () => focusedField;
/** The focused text field on the phone and whether the keyboard is up for it, or null. */
export const usePhoneFocusedField = () => useSyncExternalStore(subscribeFocusedField, readFocusedField, readFocusedField);
/** Where the phone's focused field is for the screen whose field ids are `scope` or start `scope.`. */
export type PhoneFieldIn = "none" | "other" | "here" | "typing";
const fieldIn = (scope: string): PhoneFieldIn => {
  const f = focusedField;
  if (!f) return "none";
  if (f.id !== scope && f.id?.startsWith(`${scope}.`) !== true) return "other";
  return f.keyboard ? "typing" : "here";
};
/** usePhoneFocusedField for one screen: re-renders only when the answer for `scope` changes. */
export function usePhoneFieldIn(scope: string): PhoneFieldIn {
  const read = useCallback(() => fieldIn(scope), [scope]);
  return useSyncExternalStore(subscribeFocusedField, read, read);
}

// The phone's Files tab keeps Drive pictures it has shown in its caches: a picture's file there, by Drive path,
// lets the file viewer's strip show it without downloading it again.
let cachedDrivePicture: ((drivePath: string) => string | null) | null = null;
export const setPhoneDrivePictures = (find: (drivePath: string) => string | null) => {
  cachedDrivePicture = find;
};
export const phoneDrivePicture = (drivePath: string): string | null => cachedDrivePicture?.(drivePath) ?? null;

// The phone's Files tab also makes a video's poster and a PDF's first page (packages/mobile-rune
// ui/phone/pages/files/thumbnails.ts), kept in the same caches: the strip asks it for those. `peer`:
// the file is in a paired computer's own Drive (that computer's chat, and the version it names), read
// only from that computer and kept apart from the account Drive's file at the same path.
export type PhonePeerDriveFile = { owner: string; version: string };
type PhoneDriveThumbnails = (kind: "image" | "video" | "pdf", drivePath: string, peer?: PhonePeerDriveFile | null) => Promise<string | null>;
let driveThumbnails: PhoneDriveThumbnails | null = null;
export const setPhoneDriveThumbnails = (make: PhoneDriveThumbnails) => {
  driveThumbnails = make;
};
export const phoneDriveThumbnail = (kind: "image" | "video" | "pdf", drivePath: string, peer?: PhonePeerDriveFile | null): Promise<string | null> | null =>
  driveThumbnails?.(kind, drivePath, peer) ?? null;

// The phone viewer's pictures on disk (packages/mobile-rune ui/phone/viewer-pictures.ts): a Drive
// picture by whose Drive it is, its path and version, drawn from a file in the app's caches so a
// page swiped back to, a file opened again or one opened after a relaunch shows at once.
export type PhonePictureRef = { drivePath: string; owner: string | null; version: string | null };
export type PhoneViewerPictures = {
  /** Whether pictures can be kept now (an account is signed in). */
  enabled(): boolean;
  /** The picture's file when the phone already has this version of it. */
  peek(ref: PhonePictureRef): string | null;
  /** A copy of the file the phone keeps from elsewhere (another version, a chat card's, the Files tab's tile), to draw until it's here. */
  placeholder(ref: PhonePictureRef): string | null;
  /** The copy a Files tile or chat card drew (any version): the engine has it decoded already, small, so it draws at once while the viewer's own decodes. */
  drawnCopy(ref: PhonePictureRef): string | null;
  /** Reads it (`read`, once for any number of asks) into a file and answers with that file; null when it isn't a picture to keep. */
  fetch(ref: PhonePictureRef, read: () => Promise<{ bytes: Uint8Array; truncated?: boolean }>): Promise<string | null>;
  /** The picture's size when it is too long for the engine to draw (a side over 8,192 px), read from the file's first bytes; null for every other. */
  oversize?(path: string): { width: number; height: number } | null;
  /** The page `html` written beside the picture (a page loaded from a file reads only its own folder), as `file://…`; null when it can't be written. */
  largePage?(path: string, html: string): string | null;
};
let viewerPictures: PhoneViewerPictures | null = null;
export const setPhoneViewerPictures = (pictures: PhoneViewerPictures) => {
  viewerPictures = pictures;
};
export const phoneViewerPictures = (): PhoneViewerPictures | null => viewerPictures;
// Saving a file the viewer shows: the phone hands it to the system (packages/mobile-rune
// ui/phone/save-file.ts), iOS's share sheet (Save to Files, Save Image, AirDrop) and Android's
// Create Document screen, whether it is on the phone, in the Drive or in a paired computer's Drive.
export type PhoneSaveTarget = { name: string } & ({ path: string } | { drivePath: string; owner?: string | null });
/** `saved`: written where the person chose (Android); `handed`: the share sheet has it (iOS); `canceled`. */
export type PhoneSaveResult = "saved" | "handed" | "canceled";
type PhoneFileSaver = (target: PhoneSaveTarget) => Promise<PhoneSaveResult>;
let fileSaver: PhoneFileSaver | null = null;
export const setPhoneFileSaver = (save: PhoneFileSaver) => {
  fileSaver = save;
};
export const phoneFileSaver = (): PhoneFileSaver | null => fileSaver;

// The phone has one composer, the chat's: over a file or view it paints above the viewer, and the
// viewer's own row sits on top of it. The chat reports its composer stack (cards above it
// included) and the composer its pill, so that row rides the composer as it grows.
type Rect = { x: number; y: number; w: number; h: number };
let composerStack: Rect | null = null;
let composerAboveH = 0;
let composerPillReach: number | null = null;
let composerReach = 0;
const composerListeners = new Set<() => void>();
function republishComposerReach() {
  if (!composerStack) return;
  // With nothing above it, the row clears the pill; with cards above, the cards.
  const next = composerAboveH < 0.5 && composerPillReach !== null ? composerPillReach : composerStack.h;
  if (Math.abs(composerReach - next) < 0.5) return;
  composerReach = next;
  for (const listener of composerListeners) listener();
}
export const notePhoneComposerStack = (r: Rect) => {
  composerStack = r;
  republishComposerReach();
};
export const notePhoneComposerAbove = (h: number) => {
  const flipped = h >= 0.5 !== composerAboveH >= 0.5;
  composerAboveH = h;
  republishComposerReach();
  if (flipped) for (const listener of composerListeners) listener();
};
// The chat's scroll box, which the floating chrome's tap shields hand a drag to (`wheelScrolls`):
// a tap in a gap around the top bar or the composer does nothing, a drag there scrolls the chat.
let chatScrollId: string | undefined;
const chatScrollListeners = new Set<() => void>();
export const notePhoneChatScroll = (id: string | undefined) => {
  if (chatScrollId === id) return;
  chatScrollId = id;
  for (const listener of chatScrollListeners) listener();
};
const subscribeChatScroll = (listener: () => void) => {
  chatScrollListeners.add(listener);
  return () => {
    chatScrollListeners.delete(listener);
  };
};
const readChatScroll = () => chatScrollId;
// How far the chat's scroll box runs up under the status bar (PhoneChatColumn's lift): that strip
// is the status bar's, behind its fade, so a field scrolled into view must clear it.
let chatTopLift = 0;
export const notePhoneChatTopLift = (lift: number) => {
  chatTopLift = lift;
};
/** How much of a scroll box's top is hidden under the status bar: the chat's lift, else nothing. */
export const phoneScrollHiddenTop = (id: string) => (id === chatScrollId ? chatTopLift : 0);
/** The id of the phone chat's scroll box, once the chat has mounted. */
export const usePhoneChatScrollId = () => useSyncExternalStore(subscribeChatScroll, readChatScroll, readChatScroll);

/**
 * How tall the chat's composer stack (the cards above the composer and the composer itself) may
 * grow, in points: from the keyboard's top edge (the bottom bar's while it's down) up to just under
 * the top bar and a docked mini player, so a tall card never runs up over them. Null until the
 * phone's chrome has measured it (PhoneChrome).
 */
let composerRoom: number | null = null;
const composerRoomListeners = new Set<() => void>();
export const setPhoneComposerRoom = (next: number | null) => {
  const rounded = next === null ? null : Math.max(0, Math.round(next));
  if (rounded === composerRoom) return;
  composerRoom = rounded;
  for (const listener of composerRoomListeners) listener();
};
const subscribeComposerRoom = (listener: () => void) => {
  composerRoomListeners.add(listener);
  return () => {
    composerRoomListeners.delete(listener);
  };
};
const readComposerRoom = () => composerRoom;
export const usePhoneComposerRoom = () => useSyncExternalStore(subscribeComposerRoom, readComposerRoom, readComposerRoom);

/** The id of the column above the phone composer's pill (the reply peek and cards). */
export const PHONE_COMPOSER_ABOVE_ID = "phone-composer-above";
/** The pill's top over the composer's bottom edge: its height and the padding under it. */
export const notePhoneComposerPill = (reach: number) => {
  composerPillReach = reach;
  republishComposerReach();
};
const subscribeComposerReach = (listener: () => void) => {
  composerListeners.add(listener);
  return () => {
    composerListeners.delete(listener);
  };
};
const readComposerReach = () => composerReach;
/** How far the chat's composer reaches up from its bottom edge (its pill, or the cards above it); 0 before it has laid out. */
export const usePhoneComposerReach = () => useSyncExternalStore(subscribeComposerReach, readComposerReach, readComposerReach);
const readComposerHasAbove = () => composerAboveH >= 0.5;
/** Whether anything stands above the phone composer's pill (`PHONE_COMPOSER_ABOVE_ID` has height). */
export const usePhoneComposerHasAbove = () => useSyncExternalStore(subscribeComposerReach, readComposerHasAbove, readComposerHasAbove);
/**
 * The top edge (window points) of the full-bleed viewer's bottom row (its close / title / turn
 * controls, and the filmstrip when open) while it shows over the chat's composer; null otherwise.
 * The chat's new-reply peek, which floats over the composer stack, sits above it instead of on it.
 */
let viewerRowTop: number | null = null;
const viewerRowListeners = new Set<() => void>();
export const notePhoneViewerRowTop = (top: number | null) => {
  const next = top === null ? null : Math.round(top);
  if (next === viewerRowTop) return;
  viewerRowTop = next;
  for (const listener of viewerRowListeners) listener();
};
const subscribeViewerRow = (listener: () => void) => {
  viewerRowListeners.add(listener);
  return () => {
    viewerRowListeners.delete(listener);
  };
};
const readViewerRowTop = () => viewerRowTop;
export const usePhoneViewerRowTop = () => useSyncExternalStore(subscribeViewerRow, readViewerRowTop, readViewerRowTop);
/** Paint order of the chat's composer while the phone's full-bleed viewer is open: over the viewer (44) and its row (46), under the tab bar (48). */
export const PHONE_VIEWER_COMPOSER_RAISE = 47;
