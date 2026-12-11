import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { HostElement } from "../../../host/reconciler";
import type { Drag } from "../../../host/rune-jsx/props";
import type { FileEntry } from "@/features/workspace-display/files-index";
import type { DisplayTab } from "@/features/workspace-display/types";
import { CloudFileSource } from "@/features/cloud/CloudFileSource";
import { showSibling } from "@/shell/workspace-stage/viewer-siblings";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { look, useTokens } from "../../theme";
import { useViewerInsets } from "../phone";
import { MediaPagePreview } from "../display/media-tab/MediaTabContent";
import { PhonePictureFallback, usePhonePicture } from "../display/media-tab/phone-picture";
import { useDriveStripThumbnail } from "./strip-thumbnails";
import { ViewerPagerContext, type ViewerPager } from "./viewer-pager";

/**
 * The phone viewer's sideways pager, as iOS Photos pages: from the first point the finger moves,
 * the item rides it 1:1 with the one beside it sliding in a gap away; past the first or last item
 * it gives like a rubber band; let go past half way (or flicked) it springs on to the next item,
 * else back. The item changes the moment the finger lifts (its real body takes over from the
 * preview that slid in), so the next swipe can start while the spring still runs.
 *
 * Every item is a slot keyed by its id, placed at its offset from the current one: a change of
 * current item moves each slot from where it is drawn to its new place on one spring.
 */

/** Between two pages while they slide, as in Photos. */
const PAGE_GAP = 20;
const PAGE_SPRING = { dur: 0.34, bounce: 0 };
/** How long a let-go spring runs, after which the slots land at once again (an open, a filmstrip tap). */
const SETTLE_MS = 420;
/** A pull down past this much of the height (or thrown down) closes the viewer. */
const DISMISS_FRACTION = 0.16;
const DISMISS_SPEED = 800;
/** How far the page shrinks as it is pulled down half the height. */
const PULL_SHRINK = 0.14;
/** The page carrying on down and fading as the viewer closes, before it goes. */
const DISMISS_OUT_MS = 170;
const DISMISS_OUT = { dur: 0.2, bounce: 0 };
/** Past this the finger has chosen its axis; along the other one the pager lets it be. */
const AXIS_SLOP = 6;
/** Let go past this much of the width, counting the throw, it turns the page. */
const TURN_FRACTION = 0.5;
/** Seconds of the throw's speed added to where the finger let go (UIScrollView's projection, shortened). */
const THROW_S = 0.2;
/** A flick at least this fast (points per second) the way it moved turns the page however short. */
const FLICK_SPEED = 420;
/** The stretch of the finger's path (ms) a throw's speed is read over, and how long a pause in it can be. */
const VELOCITY_WINDOW_MS = 100;
const STALE_MS = 40;

/** The kinds a sideways drag pages that don't scroll: their drags (or the ones the picture or player hands over) are the pager's. */
const PAGEABLE: ReadonlySet<DisplayTab["kind"]> = new Set(["image", "video", "audio", "model3d", "download"]);
/**
 * The kinds that scroll in the engine: their scroll views keep the drags they use and hand the
 * pager the rest (`scrollHandoff`): sideways where they can't scroll that way (a zoomed PDF pans to
 * its edge first), down while at their top. Office files draw in a web view, whose touches are its
 * page's, so the handoff only reaches them where Stella draws them itself (a CSV's table).
 * A page or a View takes its own touches and doesn't page.
 */
// None on this tree: the Android 1.1.7 binary's engine has no handoff (mobile/handoff.rs came with
// 1.1.8), so an `onDrag` pager over a document would take its scrolls. Documents scroll and don't page.
const HANDS_OFF: ReadonlySet<DisplayTab["kind"]> = new Set([]);

export const pagesSideways = (kind: DisplayTab["kind"] | undefined): boolean => Boolean(kind && (PAGEABLE.has(kind) || HANDS_OFF.has(kind)));
const handsOff = (kind: DisplayTab["kind"] | undefined): boolean => Boolean(kind && HANDS_OFF.has(kind));

/** UIScrollView's rubber band: the further past the end, the less it follows. */
const rubberBand = (d: number, w: number): number => {
  if (w <= 0) return d * 0.3;
  const a = Math.abs(d);
  return Math.sign(d) * (1 - 1 / ((a * 0.55) / w + 1)) * w;
};

/** Lands a change in the frame it's made, on the slot alone (`instant` would also stop the motion of everything inside it: a picture's zoom glide, a player's fades). */
const AT_ONCE = { dur: 0 };

/** Where a critically damped spring of `PAGE_SPRING`'s length that set off from `from` toward 0 is after `t` seconds. */
const springAt = (from: number, t: number): number => {
  const w = (2 * Math.PI) / PAGE_SPRING.dur;
  return from * (1 + w * t) * Math.exp(-w * t);
};

type Axis = "none" | "x" | "y";
/** `drawn`: a body kept warm for the page beside the current one, drawn there (sliding in or out) though not active. */
export type PagerBody = { item: DisplayTab; active: boolean; drawn?: boolean };

function usePhoneViewerPager({
  shownId,
  kind,
  siblings,
  onPaged,
  onDismiss,
}: {
  shownId: string | null;
  kind: DisplayTab["kind"] | undefined;
  siblings: readonly FileEntry[];
  /** The item the pager turned to, the moment it does (before the viewer's store says so). */
  onPaged: (id: string) => void;
  /** A pull down let go far enough: close the viewer. */
  onDismiss: () => void;
}) {
  // Where the finger has the pages, across and down: set on the engine for each move (`paint`),
  // never React state, so a move re-renders nothing (a JIT-less phone rendered the pager and its
  // slots for every move and the page trailed the finger).
  const offset = useRef(0);
  const pullY = useRef(0);
  const [dismissing, setDismissing] = useState(false);
  const [height, setHeight] = useState(0);
  const [live, setLive] = useState(false);
  const [settling, setSettling] = useState(false);
  // Whether a pull has the page away (down) and whether what is under the viewer must show: they change as a pull starts and ends.
  const [pulled, setPulled] = useState({ away: false, uncovered: false });
  // The item turned to while the viewer's store catches up with it.
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const currentId = pendingId ?? shownId;
  const index = currentId ? siblings.findIndex((entry) => entry.id === currentId) : -1;
  const previous = index > 0 ? siblings[index - 1]! : null;
  const next = index !== -1 ? (siblings[index + 1] ?? null) : null;
  const page = width + PAGE_GAP;
  const pageable = pagesSideways(kind) && width > 0;

  const axis = useRef<Axis>("none");
  // Where the page was when this finger took it (mid-spring it stops there), across and down.
  const base = useRef({ x: 0, y: 0 });
  const raw = useRef({ x: 0, y: 0 });
  // The finger stopped a spring on touch-down; a lift without a drag lets it run on.
  const caught = useRef(false);
  const track = useRef<{ at: number; dx: number; dy: number }[]>([]);
  const settle = useRef<{ at: number; x: number; y: number } | null>(null);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The item the pager itself turned to: the viewer showing it is the turn landing, not a change from elsewhere.
  const pagedTo = useRef<string | null>(null);
  // The slots and their elements, and the page they stand around (ahead of React the moment a turn is made).
  const slots = useRef<{ ids: readonly string[]; at: ReadonlyMap<string, number>; currentId: string | null; index: number }>({ ids: [], at: new Map(), currentId: null, index: -1 });
  const slotEls = useRef(new Map<string, HostElement>());
  const backdropEl = useRef<HostElement | null>(null);
  const dismissingNow = useRef(false);
  // A pull let go short of closing, springing back: what is under the viewer stays drawn till it's home.
  const pullReturningNow = useRef(false);
  // The latest of what the handlers read, so the pager's identity holds across renders.
  const now = useRef({ page, width, height, previous, next, shownId, pageable, siblings, onPaged, onDismiss });
  now.current = { page, width, height, previous, next, shownId, pageable, siblings, onPaged, onDismiss };

  /** Puts every slot, and the backdrop, where the finger and the current page have them: at once (a move) or on `motion`. */
  const paint = useCallback((motion: { dur: number; bounce?: number }) => {
    const n = now.current;
    const s = slots.current;
    const dismissed = dismissingNow.current;
    const y = pullY.current;
    const pull = dismissed ? 1 : n.height > 0 ? Math.min(1, Math.max(0, y) / (n.height * 0.5)) : 0;
    for (const id of s.ids) {
      const el = slotEls.current.get(id);
      if (!el) continue;
      const place = slotPlace(id, s, n.page, offset.current);
      const current = place.rel === 0;
      el.set({ x: place.x, y: current ? y : 0, scale: current ? 1 - PULL_SHRINK * pull : 1, opacity: current && dismissed ? 0 : 1, motion });
    }
    backdropEl.current?.set({ opacity: 1 - pull, motion });
    const away = y > 0 || dismissed;
    const uncovered = y !== 0 || dismissed || pullReturningNow.current;
    setPulled((was) => (was.away === away && was.uncovered === uncovered ? was : { away, uncovered }));
  }, []);
  /** The pages where the finger has them, `x` across and `y` down, landing at once. */
  const follow = useCallback(
    (x: number, y: number) => {
      offset.current = x;
      pullY.current = y;
      paint(AT_ONCE);
    },
    [paint],
  );

  const clearTimers = () => {
    if (settleTimer.current) clearTimeout(settleTimer.current);
    if (dismissTimer.current) clearTimeout(dismissTimer.current);
    settleTimer.current = null;
    dismissTimer.current = null;
    settle.current = null;
  };
  useEffect(() => clearTimers, []);

  useEffect(() => {
    if (shownId !== null && shownId === pagedTo.current) {
      // The turn landed in the store: the slots already stand where it put them.
      pagedTo.current = null;
      setPendingId(null);
      return;
    }
    // Another item (or none) took the viewer some other way: closed, a filmstrip tap, a new open.
    // Whatever gesture, spring or close was under way belonged to the item before.
    pagedTo.current = null;
    clearTimers();
    axis.current = "none";
    caught.current = false;
    dismissingNow.current = false;
    pullReturningNow.current = false;
    offset.current = 0;
    pullY.current = 0;
    setPendingId(null);
    setDismissing(false);
    setLive(false);
    setSettling(false);
    slots.current = { ...slots.current, currentId: shownId, index: shownId ? now.current.siblings.findIndex((entry) => entry.id === shownId) : -1 };
    paint(AT_ONCE);
  }, [shownId, paint]);

  /** The page springs home from (`x`, `y`): across from a let-go or a turn, down from a pull let go short. */
  const springFrom = useCallback((x: number, y: number) => {
    settle.current = { at: performance.now(), x, y };
    setSettling(true);
    if (y !== 0) pullReturningNow.current = true;
    paint(PAGE_SPRING);
    if (settleTimer.current) clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(() => {
      settleTimer.current = null;
      settle.current = null;
      pullReturningNow.current = false;
      setSettling(false);
      // A turn the store never took (the item went away): show what it shows.
      if (pagedTo.current) {
        pagedTo.current = null;
        setPendingId(null);
      }
    }, SETTLE_MS);
  }, [paint]);

  const cancel = useCallback(() => {
    const was = axis.current;
    axis.current = "none";
    if (was === "none" && !caught.current) return;
    caught.current = false;
    setLive(false);
    offset.current = 0;
    pullY.current = 0;
    springFrom(raw.current.x, raw.current.y);
  }, [springFrom]);

  const drag = useCallback(
    (d: Drag) => {
      const n = now.current;
      if (!n.pageable) return;
      // A lost gesture turns no page and closes nothing: the page springs home from where it was.
      if (d.phase === "end" && d.cancelled) {
        cancel();
        return;
      }
      const at = performance.now();
      if (d.phase === "start") {
        axis.current = "none";
        caught.current = false;
        track.current = [{ at, dx: 0, dy: 0 }];
        const s = settle.current;
        if (!s) {
          base.current = { x: 0, y: 0 };
          raw.current = { x: 0, y: 0 };
          return;
        }
        // A finger on a page still springing stops it where it is drawn, as a scroll view's does.
        const t = (at - s.at) / 1000;
        base.current = { x: springAt(s.x, t), y: springAt(s.y, t) };
        raw.current = { ...base.current };
        caught.current = true;
        if (settleTimer.current) clearTimeout(settleTimer.current);
        settleTimer.current = null;
        settle.current = null;
        setSettling(false);
        setLive(true);
        follow(base.current.x, base.current.y);
        return;
      }
      // Points per second over the last `VELOCITY_WINDOW_MS` of the finger's path: a finger that
      // stopped before it lifted throws nothing, however fast it came (the engine may hand over the
      // last moves and the lift in one batch, so per-event deltas can't tell).
      const samples = track.current;
      samples.push({ at, dx: d.dx, dy: d.dy });
      while (samples.length > 2 && at - samples[0]!.at > VELOCITY_WINDOW_MS) samples.shift();
      const first = samples[0]!;
      const span = (at - first.at) / 1000;
      const moving = span > 0 && at - first.at <= VELOCITY_WINDOW_MS + STALE_MS;
      const v = moving ? (d.dx - first.dx) / Math.max(span, 0.016) : 0;
      const vy = moving ? (d.dy - first.dy) / Math.max(span, 0.016) : 0;
      if (axis.current === "none" && Math.max(Math.abs(d.dx), Math.abs(d.dy)) > AXIS_SLOP) {
        // The axis is the one the finger set off along, for the rest of the drag: sideways pages,
        // down pulls the viewer away (up only gives a little).
        axis.current = Math.abs(d.dx) >= Math.abs(d.dy) ? "x" : "y";
        caught.current = false;
        setLive(true);
      }
      if (axis.current === "none") {
        if (d.phase !== "end") return;
        // A tap on a page caught mid-spring lets it spring on home.
        if (caught.current) {
          caught.current = false;
          setLive(false);
          offset.current = 0;
          pullY.current = 0;
          springFrom(base.current.x, base.current.y);
        }
        return;
      }
      if (axis.current === "y") {
        const down = base.current.y + d.dy;
        const y = down > 0 ? down : rubberBand(down, n.height) * 0.4;
        raw.current = { x: base.current.x, y };
        if (d.phase !== "end") {
          follow(base.current.x, y);
          return;
        }
        axis.current = "none";
        setLive(false);
        if (y > 0 && (y > n.height * DISMISS_FRACTION || (vy > DISMISS_SPEED && y > AXIS_SLOP * 2))) {
          // It carries on down as it fades, then the viewer goes, if it still shows the item pulled.
          const pulled = n.shownId;
          dismissingNow.current = true;
          setDismissing(true);
          pullY.current = Math.max(y, n.height * 0.35) + Math.min(Math.max(vy, 0) * 0.12, n.height * 0.3);
          paint(DISMISS_OUT);
          if (dismissTimer.current) clearTimeout(dismissTimer.current);
          dismissTimer.current = setTimeout(() => {
            dismissTimer.current = null;
            if (now.current.shownId === pulled) now.current.onDismiss();
          }, DISMISS_OUT_MS);
          return;
        }
        offset.current = 0;
        pullY.current = 0;
        springFrom(base.current.x, y);
        return;
      }
      let x = base.current.x + d.dx;
      if ((x > 0 && !n.previous) || (x < 0 && !n.next)) x = rubberBand(x, n.width);
      raw.current = { x, y: base.current.y };
      if (d.phase !== "end") {
        follow(x, base.current.y);
        return;
      }
      axis.current = "none";
      setLive(false);
      const thrown = x + v * THROW_S;
      const half = n.width * TURN_FRACTION;
      const forward = (thrown < -half || (v < -FLICK_SPEED && x < 0)) && n.next ? n.next : null;
      const back = !forward && (thrown > half || (v > FLICK_SPEED && x > 0)) && n.previous ? n.previous : null;
      const target = forward ?? back;
      offset.current = 0;
      pullY.current = 0;
      if (!target) {
        springFrom(x, base.current.y);
        return;
      }
      // The page beside becomes the current one where it is drawn (a page over), and springs home:
      // the slots move to stand around it now, before React hears of the turn.
      slots.current = { ...slots.current, currentId: target.id, index: n.siblings.findIndex((entry) => entry.id === target.id) };
      springFrom(forward ? x + n.page : x - n.page, base.current.y);
      pagedTo.current = target.id;
      setPendingId(target.id);
      n.onPaged(target.id);
      if (n.shownId) showSibling(n.shownId, target);
    },
    [springFrom, cancel, follow, paint],
  );
  const pager = useMemo<ViewerPager>(() => ({ drag, cancel }), [drag, cancel]);
  const onFrame = useCallback((s: { w: number; h: number }) => {
    setWidth((w) => (w === s.w ? w : s.w));
    setHeight((h) => (h === s.h ? h : s.h));
  }, []);
  /** The motion a render's placing lands on: the spring of a let-go or a turn, the close's, or at once. */
  const motion = dismissing ? DISMISS_OUT : live || !settling ? AT_ONCE : PAGE_SPRING;
  return { pager: pageable ? pager : null, handoff: pageable && handsOff(kind), currentId, index, previous, next, offset, pullY, dismissing, away: pulled.away, uncovered: pulled.uncovered, settling, page, motion, slots, slotEls, backdropEl, paint, onFrame, pageable };
}

/** Where slot `id` stands across: the page shown at 0, the ones beside a page over (riding the finger's `offset`), the rest two pages off, out of sight. */
function slotPlace(id: string, s: { at: ReadonlyMap<string, number>; currentId: string | null; index: number }, page: number, offset: number): { rel: number | null; x: number } {
  const i = s.at.get(id);
  const rel = id === s.currentId ? 0 : i !== undefined && s.index !== -1 ? i - s.index : null;
  const near = rel !== null && Math.abs(rel) <= 1;
  // Pages further off wait two pages over, out of sight, so they never cross the screen; a body
  // kept warm for an item not in the list waits there too, never over the page shown.
  return { rel, x: rel === null ? page * 2 : near ? rel * page + offset : Math.sign(rel) * page * 2 };
}
/** The page beside, drawn from its file the way its body will draw it. */
const PagePreview = memo(function PagePreview({ entry }: { entry: FileEntry }) {
  const payload = entry.payload;
  const inner = payload.kind === "media" ? <MediaPagePreview asset={payload.asset} /> : <FilePagePreview entry={entry} />;
  const picture = payload.kind === "media" && payload.asset.kind === "image";
  return (
    // Whole the frame it mounts: a page mounted by a turn (the finger's lift) would otherwise fade in
    // from the black backdrop as it slides.
    <col absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} inert enter="none" exit="none">
      {payload.cloudDrivePath ? (
        <CloudFileSource path={payload.cloudDrivePath} owner={payload.cloudDriveOwner} fallback={picture ? <PhonePictureFallback drivePath={payload.cloudDrivePath} owner={payload.cloudDriveOwner} /> : undefined}>
          {inner}
        </CloudFileSource>
      ) : (
        inner
      )}
    </col>
  );
});

/** A document, a page or a View beside: what it is and its name, until its own body opens. */
function FilePagePreview({ entry }: { entry: FileEntry }) {
  const t = useTokens();
  const insets = useViewerInsets();
  return (
    <col grow={1} w="full" center gap={12} px={32} pt={insets.top} pb={insets.bottom}>
      <DisplayTabIcon kind={entry.kind} size={40} color={t.c.textWeak} />
      <text {...look(15, 500)} color={t.c.textBase} textAlign="center" maxLines={2} truncate>
        {entry.title}
      </text>
    </col>
  );
}

/**
 * A page two over (either way) has its picture brought onto the phone, or a video its poster, so a
 * quick run of swipes lands on pictures already here. Nothing is drawn; a video isn't downloaded.
 */
const PagePrefetch = memo(function PagePrefetch({ entry }: { entry: FileEntry }) {
  const payload = entry.payload;
  if (payload.kind !== "media" || !payload.cloudDrivePath) return null;
  if (payload.asset.kind === "video") return <PosterPrefetch drivePath={payload.cloudDrivePath} owner={payload.cloudDriveOwner ?? null} />;
  if (payload.asset.kind !== "image" || !payload.asset.filePaths[0]) return null;
  return (
    <CloudFileSource path={payload.cloudDrivePath} owner={payload.cloudDriveOwner}>
      <PicturePrefetch filePath={payload.asset.filePaths[0]} />
    </CloudFileSource>
  );
});
function PicturePrefetch({ filePath }: { filePath: string }) {
  usePhonePicture(filePath);
  return null;
}
function PosterPrefetch({ drivePath, owner }: { drivePath: string; owner: string | null }) {
  useDriveStripThumbnail("video", drivePath, true, owner);
  return null;
}

/** A picture or a video's poster draws the same under the body that takes over; a sound's card would show through its own. */
const underlays = (entry: FileEntry | undefined): boolean =>
  entry?.payload.kind === "media" && (entry.payload.asset.kind === "image" || entry.payload.asset.kind === "video");

/**
 * The slots: each item kept warm (its retained body) and the pages either side of the current one
 * (a preview until they become current), at their places relative to the current item.
 */
export function PhoneViewerPager({
  shownId,
  kind,
  bodies,
  siblings,
  background,
  renderBody,
  onPaged,
  onDismiss,
  onPulled,
}: {
  shownId: string | null;
  kind: DisplayTab["kind"] | undefined;
  bodies: readonly PagerBody[];
  siblings: readonly FileEntry[];
  /** The viewer's own backdrop, drawn here so a pull can thin it frame by frame. */
  background: string;
  /** Memoized by the viewer: a body's content never re-renders for a finger's move. */
  renderBody: (body: PagerBody) => ReactNode;
  onPaged: (id: string) => void;
  onDismiss: () => void;
  /** Whether a pull has the page away from full screen (the viewer clears its own backdrop and hides its row), and while it springs home or goes. */
  onPulled: (pulled: { away: boolean; uncovered: boolean }) => void;
}) {
  const state = usePhoneViewerPager({ shownId, kind, siblings, onPaged, onDismiss });
  const { currentId, index, previous, next, offset, pullY, dismissing, away, uncovered, settling, page, motion, slots, slotEls, backdropEl, paint, pager, handoff, pageable, onFrame } = state;
  useEffect(() => onPulled({ away, uncovered }), [away, uncovered, onPulled]);
  const entryById = useMemo(() => new Map(siblings.map((entry, i) => [entry.id, { entry, i }] as const)), [siblings]);
  const bodyById = new Map(bodies.map((body) => [body.item.id, body] as const));
  const ids: string[] = bodies.map((body) => body.item.id);
  const far = index === -1 ? [] : [siblings[index + 2], siblings[index - 2]].filter((entry): entry is FileEntry => Boolean(entry));
  for (const entry of [previous, currentId ? (entryById.get(currentId)?.entry ?? null) : null, next]) {
    if (entry && !bodyById.has(entry.id)) ids.push(entry.id);
  }
  // What `paint` places (each move, and after each render): the slots, their places in the list, the page shown.
  const at = new Map<string, number>();
  for (const id of ids) {
    const found = entryById.get(id);
    if (found) at.set(id, found.i);
  }
  slots.current = { ids, at, currentId, index };
  // A render puts the slots where they now belong (a new page, a body arriving, a spring's end); a
  // finger's moves put them there without one. A slot mounts where `paint` would put it.
  useLayoutEffect(() => paint(motion));
  const y = pullY.current;
  const pull = dismissing ? 1 : 0;
  return (
    // A sideways drag here (or handed over by the picture or player inside, or by a document's
    // scroll views where they don't scroll) pages between files; a pull down closes.
    <col id="file-viewer-docked-body" grow={1} minW={0} minH={0} w="full" h="full" clip={0} onSize={onFrame} onDrag={pager?.drag} scrollHandoff={handoff}>
      <box ref={backdropEl} absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={background} opacity={1 - pull} inert />
      <ViewerPagerContext value={pager}>
      {ids.map((id) => {
        const body = bodyById.get(id) ?? null;
        const entry = entryById.get(id);
        const place = slotPlace(id, slots.current, page, offset.current);
        const near = place.rel !== null && Math.abs(place.rel) <= 1;
        const current = place.rel === 0;
        // A page beside shows its preview (while paging is on, or a turn still springs); the current
        // one too until its body is here, and a picture's or video's under its body while it springs
        // home, so the picture or poster never blinks as the body lands.
        // A body kept warm for a page beside stays drawn there, so a turn never swaps it for a preview.
        const drawn = Boolean(body && !body.active && near && (pageable || settling));
        const shows = near && (pageable || settling) && (!body || (body.active && current && settling && underlays(entry?.entry)));
        const preview = entry && shows ? entry.entry : null;
        return (
          <col
            key={id}
            ref={(el: HostElement | null) => {
              if (el) slotEls.current.set(id, el);
              else slotEls.current.delete(id);
            }}
            absolute={{ left: 0, top: 0, right: 0, bottom: 0 }}
            x={place.x}
            y={current ? y : 0}
            opacity={current && dismissing ? 0 : 1}
            motion={motion}
            enter="none"
            exit="none"
            inert={!current}
          >
            {preview ? <PagePreview entry={preview} /> : null}
            {body ? renderBody(drawn ? { ...body, drawn } : body) : null}
          </col>
        );
      })}
      </ViewerPagerContext>
      {pageable ? far.map((entry) => <PagePrefetch key={entry.id} entry={entry} />) : null}
    </col>
  );
}