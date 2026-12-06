import { useSyncExternalStore } from "react";
import { fileViewer } from "@/features/workspace-display/file-viewer-store";
import type { DisplayFileSource } from "@/shared/hooks/display-file-source";
import { music, readMusic } from "@/features/music/music-store";
import { onPhone } from "../../phone";

// The phone's persistent player: a sound or video the file viewer was playing when it closed keeps
// playing and docks into the mini player at the top of every tab (mobile-rune ui/phone/MiniPlayer).
//
// Nothing is handed over or reloaded. The viewer keeps a closed item's body mounted (hidden) in its
// warm pool, so the very element that was playing goes on playing there: the app's own player for
// `<audio>` (ios/StellaRune/Playback.swift, android/.../Playback.kt, with the lock screen's controls),
// the engine's for an iOS `<video>`, Videos.kt for Android's. The mini player drives it by its
// element id through `stella.engine.media`, the phone keeps that body warm while it is docked
// (js/replace/.../WorkspaceStage.tsx), and tapping the bar opens the same item again, at the same
// moment, because it never stopped.
//
// One thing plays at a time. The app's player already lets only one `<audio>` play, Music's
// included; a video plays elsewhere (the engine, or Android's video player), so a play through
// `stella.engine.media.play` here also pauses the other side: a video starting pauses every other
// clip and Music, and a sound starting (Music's too) pauses any video.

export type DockClip = {
  /** The `<audio>`/`<video>` element's id. */
  id: string;
  kind: "audio" | "video";
  /** The viewer item it plays in (a display tab id, `drive:<id>` for a Drive file). */
  fileId: string;
  filePath: string;
  title: string;
  /** Where the file came from, so the mini player can draw a video's poster as the viewer does. */
  source: DisplayFileSource | null;
};

export type DockState = {
  clip: DockClip | null;
  playing: boolean;
  time: number;
  duration: number;
};

const EMPTY: DockState = { clip: null, playing: false, time: 0, duration: 0 };
const POLL_MS = 500;

let state: DockState = EMPTY;
const listeners = new Set<() => void>();
/** Every viewer clip mounted now (the shown one and the warm, hidden ones), by element id. */
const clips = new Map<string, DockClip>();
let timer: ReturnType<typeof setInterval> | null = null;

const emit = (next: DockState) => {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
};

const patch = (next: Partial<DockState>) => {
  const merged = { ...state, ...next };
  if (merged.clip === state.clip && merged.playing === state.playing && merged.time === state.time && merged.duration === state.duration) return;
  emit(merged);
};

const pauseQuietly = (id: string) => void stella.engine.media.pause(id).catch(() => undefined);

/** The player's last answer and when it came. An iOS `<video>` that isn't drawn keeps playing, but the
 * engine's clock for it only moves as it draws: an answer that hasn't moved while it plays is
 * carried on from the wall clock here. */
let reported = { time: -1, at: 0 };

const read = async () => {
  const clip = state.clip;
  if (!clip) return;
  try {
    const s = await stella.engine.media.state(clip.id);
    if (state.clip !== clip) return;
    const now = performance.now();
    const duration = s.duration ?? state.duration;
    // A time that moved is the player's; one that didn't carries on while it plays and holds while it's paused.
    const moved = s.time !== reported.time;
    const time0 = moved ? s.time : s.playing && state.playing ? Math.max(s.time, state.time + (now - reported.at) / 1000) : state.time;
    let time = time0;
    reported = { time: s.time, at: now };
    if (duration > 0) time = Math.min(time, duration);
    patch({ playing: s.playing, time, duration });
  } catch {
    // Still loading, or its element just went.
  }
};

const startPolling = () => {
  if (timer) return;
  timer = setInterval(() => void read(), POLL_MS);
};

const stopPolling = () => {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
};

const dock = (clip: DockClip, playing: boolean, time: number, duration: number) => {
  reported = { time, at: performance.now() };
  emit({ clip, playing, time, duration });
  startPolling();
};

const undock = () => {
  stopPolling();
  emit(EMPTY);
};

/**
 * The app's player carries a playing video on in Picture in Picture when Stella goes to the
 * background (iOS Playback.swift, Android Videos.kt) and says so as `phone.media {kind: "pip",
 * target, active}`; asked to go back to the app from there it sends `{kind: "restore", target}`.
 * The phone hears those (mobile-rune ui/phone/MiniPlayer.tsx) and tells this module.
 */
let pipTarget: string | null = null;
const pipListeners = new Set<() => void>();

let arbiterInstalled = false;

/** One thing plays at a time, across the app's player, the video player and Music. */
const installArbiter = () => {
  if (arbiterInstalled) return;
  arbiterInstalled = true;
  const media = stella.engine.media;
  const play = media.play.bind(media);
  media.play = ((target: string) => {
    const starting = clips.get(target);
    if (starting?.kind === "video") {
      for (const other of clips.values()) if (other.id !== target) pauseQuietly(other.id);
      if (readMusic().playing) music.followPlayer(false);
    } else {
      // A sound (a viewer's, Music's, a chat tile's): the app's player stops any other sound itself.
      for (const other of clips.values()) if (other.kind === "video" && other.id !== target) pauseQuietly(other.id);
    }
    if (state.clip?.id === target) patch({ playing: true });
    return play(target);
  }) as typeof media.play;
};

export const mediaDock = {
  /** A viewer clip mounted; returns its unmount. Its element going ends its dock too. */
  register(clip: DockClip): () => void {
    if (!onPhone()) return () => undefined;
    installArbiter();
    clips.set(clip.id, clip);
    return () => {
      if (clips.get(clip.id) === clip) clips.delete(clip.id);
      if (state.clip?.id === clip.id) undock();
    };
  },

  /**
   * The clip's viewer page went out of sight. Paging to another file pauses it, as before; the
   * viewer closing (swiped down, ‹, another tab) docks it if it was playing.
   */
  hidden(clip: DockClip): void {
    if (!onPhone() || fileViewer.getSnapshot().fileId !== null) {
      pauseQuietly(clip.id);
      return;
    }
    void stella.engine.media
      .state(clip.id)
      .then((s) => {
        const open = fileViewer.getSnapshot().fileId;
        if (!clips.has(clip.id) || open === clip.fileId) return;
        if (s.playing && open === null) dock(clips.get(clip.id) ?? clip, true, s.time, s.duration ?? 0);
        else pauseQuietly(clip.id);
      })
      .catch(() => pauseQuietly(clip.id));
  },

  /** The clip's page is on screen again (the mini player was tapped, or the file opened again): the viewer has it. */
  shown(clip: DockClip): void {
    if (state.clip?.id === clip.id) undock();
  },

  toggle(): void {
    const clip = state.clip;
    if (!clip) return;
    if (state.playing) {
      patch({ playing: false });
      pauseQuietly(clip.id);
      return;
    }
    const restart = state.duration > 0 && state.time >= state.duration - 0.25;
    patch({ playing: true, ...(restart ? { time: 0 } : {}) });
    void (restart ? stella.engine.media.seek(clip.id, 0) : Promise.resolve())
      .then(() => stella.engine.media.play(clip.id))
      .catch(() => patch({ playing: false }));
  },

  /** ×: stops it and puts the bar away. */
  stop(): void {
    const clip = state.clip;
    if (!clip) return;
    pauseQuietly(clip.id);
    undock();
  },

  /** Opens the viewer on the clip again, where it is playing now. */
  reopen(): void {
    const clip = state.clip;
    if (clip) fileViewer.open(clip.fileId);
  },

  /** Back from Picture in Picture: the viewer opens on that clip, where it is now. */
  restore(target: string): void {
    const clip = clips.get(target);
    if (!clip) return;
    if (state.clip?.id === target) this.reopen();
    else fileViewer.open(clip.fileId);
  },

  /** The clip the system's Picture in Picture window shows now, or none. */
  notePictureInPicture(target: string | null): void {
    if (target === pipTarget) return;
    pipTarget = target;
    for (const listener of pipListeners) listener();
  },

  /** The viewer item the phone keeps warm while it plays docked. */
  dockedFileId(): string | null {
    return state.clip?.fileId ?? null;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  getSnapshot(): DockState {
    return state;
  },
};

/** The clip the system's Picture in Picture window is showing now, if any. */
export const usePictureInPicture = (): string | null =>
  useSyncExternalStore(
    (listener) => {
      pipListeners.add(listener);
      return () => pipListeners.delete(listener);
    },
    () => pipTarget,
    () => pipTarget,
  );

export const useMediaDock = (): DockState => useSyncExternalStore(mediaDock.subscribe, mediaDock.getSnapshot, mediaDock.getSnapshot);