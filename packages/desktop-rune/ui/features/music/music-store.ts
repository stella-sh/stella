import { useSyncExternalStore } from "react";
import { BackendRequestError } from "@stella/contracts/backend/client";
import type { MediaJob } from "@stella/contracts/backend/media";
import { STELLA_MEDIA_MODELS } from "@stella/contracts/media-models";
import { backendClient } from "@/platform/backend/backend-client";
import { readLocalOwnerMode } from "@/platform/backend/backend-client";
import { uiState } from "@/platform/ui-state";
import { getAuthSessionSnapshot, subscribeAuthSession } from "@/global/auth/services/auth-session";
import { isConnectedAccountSession } from "@/global/auth/hooks/use-auth-session-state";
import { resolveAuthSessionCacheScope, type AuthSessionScopeData } from "@/global/auth/lib/auth-session-scope";
import { extractOutput } from "@/app/media/media-output";
import { analyzeSong, type MusicEnvelope } from "./envelope";
import { isMusicGenre, musicPrompt, parseMusicPrompt, type MusicGenre } from "./genres";

/**
 * The Music app's player. Picking a genre only chooses it; Start begins a station of that genre,
 * which keeps songs coming: while one plays, the next is already being made, so the music flows.
 * A new genre (with Start again) or a new steer makes a fresh next song and plays it as soon as it's
 * ready. Every song made for the account goes into its library, which plays any of them again.
 * Songs come from Stella's music model (BlueMetal) through `media.generate`, are kept on this
 * computer (`window.desktop.music.cache`) and analysed for the visuals.
 *
 * State lives here, outside the component, so it outlasts remounts and hot reloads.
 */

export type MusicSong = {
  /** The media job's id. */
  id: string;
  genre: MusicGenre;
  steer: string;
  state: "making" | "ready" | "failed";
  /** When it was made (ms). */
  at: number;
  /** What the player loads: the local copy, else the song's link. Unset for a library song not opened yet. */
  src?: string;
  duration?: number;
  envelope?: MusicEnvelope | null;
};

export type MusicProblem =
  | { kind: "sign-in" }
  | { kind: "plan" }
  | { kind: "limit"; message: string }
  | { kind: "failed" }
  | { kind: "unavailable" };

export type MusicState = {
  /** The genre chosen in the picker. Choosing one starts nothing. */
  genre: MusicGenre | null;
  /** The genre the station makes songs for, from Start on; null until then. */
  station: MusicGenre | null;
  steer: string;
  current: MusicSong | null;
  next: MusicSong | null;
  /** The user wants the current song playing. */
  playing: boolean;
  /** Play the next song the moment it's ready (a new station or steer, a skip, or the current one ended). */
  advanceWhenReady: boolean;
  problem: MusicProblem | null;
  /** Every song made for this account, newest first. */
  library: MusicSong[];
  /** The library song being fetched to play. */
  opening: string | null;
};

const GENRE_KEY = "stella.music.genre";
const STEER_KEY = "stella.music.steer";
const LIBRARY_KEY = "stella.music.library";
const LIBRARY_MAX = 500;
/** How many of the account's latest songs are read to fill the library from other devices. */
const LIBRARY_SYNC_LIMIT = 100;
const MAKE_ATTEMPTS = 3;

const savedGenre = uiState.getItem(GENRE_KEY);

const accountScope = (): string => resolveAuthSessionCacheScope(getAuthSessionSnapshot().data as AuthSessionScopeData);

type KeptSong = { id: string; genre: MusicGenre; steer: string; at: number; duration?: number; file?: string };

const keptSong = (song: MusicSong): KeptSong => ({
  id: song.id,
  genre: song.genre,
  steer: song.steer,
  at: song.at,
  ...(song.duration ? { duration: song.duration } : {}),
  // A copy on this computer, played from when the song's link can't be had (offline).
  ...(song.src && !/^https?:/i.test(song.src) ? { file: song.src } : {}),
});

const libraryKeyOf = (scope: string): string | null => (scope.startsWith("account:") ? `${LIBRARY_KEY}:${scope}` : null);

const loadLibrary = (scope: string): MusicSong[] => {
  const key = libraryKeyOf(scope);
  if (!key) return [];
  try {
    const parsed = JSON.parse(uiState.getItem(key) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry: Partial<KeptSong>) =>
      entry && typeof entry.id === "string" && isMusicGenre(entry.genre) && typeof entry.at === "number"
        ? [
            {
              id: entry.id,
              genre: entry.genre,
              steer: typeof entry.steer === "string" ? entry.steer : "",
              state: "ready" as const,
              at: entry.at,
              ...(typeof entry.duration === "number" ? { duration: entry.duration } : {}),
              ...(typeof entry.file === "string" ? { src: entry.file } : {}),
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
};

let libraryScope = accountScope();

let state: MusicState = {
  genre: isMusicGenre(savedGenre) ? savedGenre : null,
  station: null,
  steer: uiState.getItem(STEER_KEY) ?? "",
  current: null,
  next: null,
  playing: false,
  advanceWhenReady: false,
  problem: null,
  library: loadLibrary(libraryScope),
  opening: null,
};

const listeners = new Set<() => void>();
const set = (patch: Partial<MusicState>) => {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useMusic = (): MusicState => useSyncExternalStore(subscribe, () => state);
export const readMusic = (): MusicState => state;

const signedIn = (): boolean => !readLocalOwnerMode() && isConnectedAccountSession(getAuthSessionSnapshot().data);

/** Adds songs to the library (newer facts win), newest first, and keeps it for this account. */
const addToLibrary = (songs: MusicSong[]): void => {
  const byId = new Map(state.library.map((song) => [song.id, song]));
  for (const song of songs) {
    const known = byId.get(song.id);
    byId.set(song.id, known ? { ...known, ...song, src: song.src ?? known.src, duration: song.duration ?? known.duration } : song);
  }
  const library = [...byId.values()].sort((a, b) => b.at - a.at).slice(0, LIBRARY_MAX);
  set({ library });
  const key = libraryKeyOf(libraryScope);
  if (key) uiState.setItem(key, JSON.stringify(library.map(keptSong)));
};

const songDuration = (job: Pick<MediaJob, "output">): number | undefined => {
  const duration = (job.output as { audio?: { duration?: unknown } } | undefined)?.audio?.duration;
  return typeof duration === "number" && duration > 0 ? duration : undefined;
};

let syncing = false;

/**
 * Fills the library with the account's Music songs the server knows, made here or on another
 * device. Run each time Music comes on screen (and on a sign-in while it shows).
 */
export const syncMusicLibrary = (): void => {
  if (!signedIn() || syncing) return;
  const scope = libraryScope;
  syncing = true;
  const read = (kind?: "music") =>
    backendClient.read(
      "media.jobs",
      { since: 0, status: "succeeded", ...(kind ? { kind } : {}), limit: LIBRARY_SYNC_LIMIT },
      { timeoutMs: 20_000 },
    );
  // Older servers don't take `kind`; they get the latest jobs of every kind.
  void read("music")
    .catch((error: unknown) => {
      if (error instanceof BackendRequestError && error.code === "BAD_REQUEST") return read();
      throw error;
    })
    .then((jobs) => {
      if (scope !== libraryScope) return;
      const songs = jobs.flatMap((job): MusicSong[] => {
        if (job.kind !== "music") return [];
        const made = parseMusicPrompt(job.input.prompt);
        if (!made) return [];
        const duration = songDuration(job);
        return [{ id: job.jobId, genre: made.genre, steer: made.steer, state: "ready", at: job.completedAt ?? job.updatedAt, ...(duration ? { duration } : {}) }];
      });
      if (songs.length > 0) addToLibrary(songs);
    })
    .catch(() => undefined)
    .finally(() => {
      syncing = false;
    });
};

/** What's typed in "Guide it" but not sent yet: Start takes it, so the first song follows it. */
let steerDraft: string | null = null;
/**
 * A generation the store is waiting on; replaced when the direction changes. `key` is its request
 * key: kept across retries of an unanswered request (so a lost reply can't buy a second song) and
 * used to cancel it when it's superseded.
 */
let making: { token: number; key: string; stop: () => void } | null = null;
let makeToken = 0;

/** Drops a generation nobody will hear, on the server too, so it isn't made (or paid for). */
const abandon = (job: { key?: string; jobId?: string }): void => {
  const args = job.jobId ? { jobId: job.jobId } : job.key ? { clientRequestKey: job.key } : null;
  if (args) void backendClient.call("media.cancel", args).catch(() => undefined);
};

const stopMaking = (): void => {
  if (!making) return;
  const { key, stop } = making;
  making = null;
  stop();
  abandon({ key });
};

/** How long one watch of a song is held before it's opened again (the song isn't given up on). */
const JOB_WATCH_MS = 6 * 60_000;

const problemOf = (error: unknown): MusicProblem | "retry" => {
  if (error instanceof BackendRequestError) {
    if (error.code === "UNAUTHENTICATED") return { kind: "sign-in" };
    if (error.reason === "capability_required") return { kind: "plan" };
    if (error.reason === "usage_limit") return { kind: "limit", message: error.message };
    if (error.reason === "provider_busy" || error.code === "RATE_LIMITED" || error.retryable) return "retry";
  }
  return "retry";
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Follows one media job: the song's link and length, null when the server says it failed or is
 * gone, "unknown" when the watch dropped or ran long (the song may still come: watch it again), or
 * "broken" when the server refused the watch for good.
 */
const followJob = (jobId: string, token: number): Promise<{ url: string; duration?: number } | null | "unknown" | "broken"> =>
  new Promise((resolve) => {
    let done = false;
    let unwatch: (() => void) | null = null;
    const finish = (value: { url: string; duration?: number } | null | "unknown" | "broken") => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      unwatch?.();
      resolve(value);
    };
    const limit = setTimeout(() => finish("unknown"), JOB_WATCH_MS);
    if (making?.token === token) making.stop = () => finish(null);
    unwatch = backendClient.watch(
      "media.job",
      { jobId },
      (job) => {
        if (!job) {
          finish(null);
          return;
        }
        if (job.status === "succeeded") {
          const output = extractOutput(job.output);
          const audio = (job.output as { audio?: { duration?: unknown } } | undefined)?.audio;
          finish(output.kind === "audio" ? { url: output.url, ...(typeof audio?.duration === "number" ? { duration: audio.duration } : {}) } : null);
        } else if (job.status === "failed" || job.status === "canceled") {
          finish(null);
        }
      },
      (error) => finish(error.retryable || error.code === "UNAVAILABLE" ? "unknown" : "broken"),
    );
    // The watch can answer at once from its cache, before `unwatch` was set.
    if (done) unwatch();
  });

const keepLocally = async (song: Pick<MusicSong, "id">, url: string): Promise<{ src: string; envelope: MusicEnvelope | null }> => {
  const cache = window.desktop?.music?.cache;
  if (!cache) return { src: url, envelope: null };
  const kept = await cache(url, song.id.replace(/[^A-Za-z0-9_-]/g, "")).catch(() => null);
  if (!kept?.ok || !kept.path) return { src: url, envelope: null };
  return { src: kept.path, envelope: await analyzeSong(kept.path) };
};

/** A finished song's link, signed now (older backends: the one it finished with). */
const songLink = async (jobId: string): Promise<{ url: string; duration?: number } | null> => {
  let job: MediaJob | null = null;
  try {
    job = await backendClient.call("media.links", { jobId });
  } catch {
    job = await backendClient.read("media.job", { jobId }, { timeoutMs: 20_000 }).catch(() => null);
  }
  if (!job || job.status !== "succeeded") return null;
  const output = extractOutput(job.output);
  if (output.kind !== "audio") return null;
  const duration = songDuration(job);
  return { url: output.url, ...(duration ? { duration } : {}) };
};

/** Makes the next song for the station, replacing any song still being made. */
const makeNext = (): void => {
  const genre = state.station;
  if (!genre) return;
  stopMaking();
  const token = ++makeToken;
  const steer = state.steer;
  const ask = () => ({ key: `music-${crypto.randomUUID()}`, prompt: musicPrompt(genre, steer) });
  let request = ask();
  making = { token, key: request.key, stop: () => undefined };
  const current = () => making?.token === token;
  const placeholder: MusicSong = { id: `pending-${token}`, genre, steer, state: "making", at: Date.now() };
  set({ next: placeholder, problem: null });
  void (async () => {
    for (let attempt = 0; attempt < MAKE_ATTEMPTS; attempt += 1) {
      if (!current()) return;
      if (!signedIn()) {
        making = null;
        set({ next: null, problem: { kind: "sign-in" }, advanceWhenReady: false });
        return;
      }
      let jobId: string;
      try {
        const accepted = await backendClient.call("media.generate", {
          model: STELLA_MEDIA_MODELS.music,
          input: { prompt: request.prompt },
          clientRequestKey: request.key,
        });
        jobId = accepted.jobId;
      } catch (error) {
        if (!current()) return;
        const problem = problemOf(error);
        if (problem !== "retry") {
          making = null;
          set({ next: null, problem, advanceWhenReady: false });
          return;
        }
        // Unanswered or refused for now: the same key again, so it's never made twice.
        await wait(4_000 * (attempt + 1));
        continue;
      }
      if (!current()) {
        // Accepted after it was superseded.
        abandon({ jobId });
        return;
      }
      let finished = await followJob(jobId, token);
      // A slow song or a broken watch isn't a failed one: keep following the same job, since a new
      // request would buy a second song.
      while (finished === "unknown" && current()) {
        await wait(2_000);
        if (!current()) return;
        if (!signedIn()) {
          making = null;
          set({ next: null, problem: { kind: "sign-in" }, advanceWhenReady: false });
          return;
        }
        finished = await followJob(jobId, token);
      }
      if (!current() || finished === "unknown") return;
      if (finished === "broken") {
        making = null;
        set({ next: null, problem: signedIn() ? { kind: "failed" } : { kind: "sign-in" }, advanceWhenReady: false });
        return;
      }
      if (!finished) {
        // That song failed: the next try is a new request.
        request = ask();
        if (making) making.key = request.key;
        await wait(2_000);
        continue;
      }
      const { src, envelope } = await keepLocally({ id: jobId }, finished.url);
      if (!current()) return;
      making = null;
      onReady({ id: jobId, genre, steer, state: "ready", at: Date.now(), src, envelope, ...(finished.duration ? { duration: finished.duration } : {}) });
      return;
    }
    if (current()) {
      making = null;
      set({ next: null, problem: { kind: "failed" }, advanceWhenReady: false });
    }
  })();
};

const onReady = (song: MusicSong): void => {
  set({ next: song });
  addToLibrary([song]);
  if (!state.current || state.advanceWhenReady) advance();
};

/** The next song becomes the current one, and the one after it starts being made. */
const advance = (): void => {
  const next = state.next;
  if (!next || next.state !== "ready") return;
  openToken += 1;
  set({ current: next, next: null, playing: true, advanceWhenReady: false, opening: null });
  makeNext();
};

/** The library song after the current one (older), for playing on when no station runs. */
const libraryAfterCurrent = (): MusicSong | null => {
  const current = state.current;
  if (!current) return null;
  const index = state.library.findIndex((song) => song.id === current.id);
  return index >= 0 ? (state.library[index + 1] ?? null) : null;
};

let openToken = 0;

/** Plays a library song: its file here, else a fresh link to it. */
const openSong = async (id: string, fresh = false): Promise<void> => {
  const song = state.library.find((entry) => entry.id === id);
  if (!song) return;
  if (state.current?.id === id && !fresh) {
    // The latest pick wins over one still loading.
    openToken += 1;
    set({ opening: null, ...(state.playing ? {} : { playing: true }) });
    return;
  }
  // The station's next song, already here: it plays now and the station makes the one after.
  if (state.next?.id === id && state.next.state === "ready") {
    advance();
    return;
  }
  const token = ++openToken;
  set({ opening: id, problem: state.problem?.kind === "unavailable" ? null : state.problem });
  const link = await songLink(id).catch(() => null);
  if (token !== openToken) return;
  let found: { src: string; envelope: MusicEnvelope | null } | null = null;
  if (link) found = await keepLocally(song, link.url);
  else if (song.src) found = { src: song.src, envelope: window.desktop?.music ? await analyzeSong(song.src).catch(() => null) : null };
  if (token !== openToken) return;
  if (!found) {
    set({ opening: null, problem: { kind: "unavailable" } });
    return;
  }
  const opened: MusicSong = { ...song, state: "ready", src: found.src, envelope: found.envelope, ...(link?.duration ? { duration: link.duration } : {}) };
  // A reload of the current song mounts a new player: the old one failed.
  if (fresh && state.current?.id === id) set({ current: null });
  set({ current: opened, playing: true, opening: null, problem: null });
  addToLibrary([opened]);
};

export const music = {
  /** Chooses a genre; nothing starts until Start. */
  choose(genre: MusicGenre): void {
    uiState.setItem(GENRE_KEY, genre);
    set({ genre, problem: state.problem?.kind === "sign-in" ? null : state.problem });
  },

  /** Starts (or switches) the station to the chosen genre; its first song plays as soon as it's made. */
  start(): void {
    const genre = state.genre;
    if (!genre) return;
    if (!signedIn()) {
      set({ problem: { kind: "sign-in" } });
      return;
    }
    if (steerDraft !== null) {
      const steer = steerDraft.trim().slice(0, 300);
      steerDraft = null;
      if (steer !== state.steer) {
        uiState.setItem(STEER_KEY, steer);
        set({ steer });
      }
    }
    if (genre === state.station && state.next !== null) return;
    set({ station: genre, problem: null, advanceWhenReady: state.current !== null });
    makeNext();
  },

  /** The one hint that guides what comes next; a running station makes its next song with it and plays it when ready. */
  /** "Guide it" as typed, not sent yet. */
  editSteer(text: string): void {
    steerDraft = text;
  },

  readSteerDraft(): string | null {
    return steerDraft;
  },

  steer(text: string): void {
    steerDraft = null;
    const steer = text.trim().slice(0, 300);
    if (steer === state.steer) return;
    uiState.setItem(STEER_KEY, steer);
    set({ steer });
    if (!state.station || !signedIn()) return;
    set({ advanceWhenReady: state.current !== null });
    makeNext();
  },

  /** Something outside the app (lock screen, headphones, a call) paused or resumed the song: follow it. */
  followPlayer(playing: boolean): void {
    if (state.current && state.playing !== playing) set({ playing });
  },

  toggle(): void {
    if (state.current) set({ playing: !state.playing });
  },

  /** Whether Next has somewhere to go: the station, or an older song in the library. */
  canSkip(): boolean {
    return state.station !== null || libraryAfterCurrent() !== null;
  },

  /** Next song now: the station's when it's ready (until then the current one keeps playing), else the library's next. */
  skip(): void {
    if (state.station) {
      if (state.next?.state === "ready") {
        advance();
        return;
      }
      set({ advanceWhenReady: true });
      if (!state.next) makeNext();
      return;
    }
    const after = libraryAfterCurrent();
    if (after) void openSong(after.id);
  },

  /** The player reached the end of the current song. */
  ended(): void {
    if (state.station) {
      if (state.next?.state === "ready") {
        advance();
        return;
      }
      set({ advanceWhenReady: true, playing: false });
      if (!state.next) makeNext();
      return;
    }
    // A song picked by hand is still loading: it plays next, not the one after this.
    set({ playing: false });
    if (state.opening) return;
    const after = libraryAfterCurrent();
    if (after) void openSong(after.id);
  },

  /** Plays a song from the library; a running station carries on after it. */
  play(id: string): void {
    // After the player failed on it, picking it again reloads it with a fresh link.
    void openSong(id, state.current?.id === id && state.problem?.kind === "failed");
  },

  /** The player couldn't play the current song: stop here rather than buy more songs it can't play. */
  playbackFailed(): void {
    set({ playing: false, advanceWhenReady: false, problem: { kind: "failed" } });
  },

  /** After a sign-in, a plan change or a failure: try the station again. */
  retry(): void {
    const failed = state.problem?.kind === "failed";
    set({ problem: null });
    // A library song the player couldn't play: load it again with a fresh link (nothing is made).
    if (failed && !state.station && state.current) {
      void openSong(state.current.id, true);
      return;
    }
    if (state.next?.state === "ready") {
      advance();
      return;
    }
    if (state.station) {
      set({ advanceWhenReady: state.current !== null });
      makeNext();
    }
  },

  clearProblem(): void {
    set({ problem: null });
  },
};

// Another account (or a sign-out) ends the station: nothing of one account plays or spends on another's.
let identity = getAuthSessionSnapshot().identityRevision;
subscribeAuthSession(() => {
  const scope = accountScope();
  const revision = getAuthSessionSnapshot().identityRevision;
  if (revision === identity && scope === libraryScope) return;
  identity = revision;
  stopMaking();
  openToken += 1;
  libraryScope = scope;
  steerDraft = null;
  set({ station: null, current: null, next: null, playing: false, advanceWhenReady: false, problem: null, library: loadLibrary(scope), opening: null });
});
