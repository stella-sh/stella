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

export type MusicSong = {
  id: string;
  genre: MusicGenre;
  steer: string;
  state: "making" | "ready" | "failed";
  at: number;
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
  station: MusicGenre | null;
  steer: string;
  current: MusicSong | null;
  next: MusicSong | null;
  playing: boolean;
  advanceWhenReady: boolean;
  problem: MusicProblem | null;
  library: MusicSong[];
  opening: string | null;
};

const GENRE_KEY = "stella.music.genre";
const STEER_KEY = "stella.music.steer";
const LIBRARY_KEY = "stella.music.library";
const LIBRARY_MAX = 500;
const LIBRARY_SYNC_LIMIT = 100;
const MAKE_ATTEMPTS = 3;
const NEXT_LEAD_MIN_S = 45;
const NEXT_LEAD_MAX_S = 120;

const savedGenre = uiState.getItem(GENRE_KEY);

const accountScope = (): string => resolveAuthSessionCacheScope(getAuthSessionSnapshot().data as AuthSessionScopeData);

type KeptSong = { id: string; genre: MusicGenre; steer: string; at: number; duration?: number; file?: string };

const keptSong = (song: MusicSong): KeptSong => ({
  id: song.id,
  genre: song.genre,
  steer: song.steer,
  at: song.at,
  ...(song.duration ? { duration: song.duration } : {}),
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

let steerDraft: string | null = null;
let making: { token: number; key: string; stop: () => void } | null = null;
let makeToken = 0;
let lastMakeMs = 0;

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
    if (done) unwatch();
  });

const keepLocally = async (song: Pick<MusicSong, "id">, url: string): Promise<{ src: string; envelope: MusicEnvelope | null }> => {
  const cache = window.desktop?.music?.cache;
  if (!cache) return { src: url, envelope: null };
  const kept = await cache(url, song.id.replace(/[^A-Za-z0-9_-]/g, "")).catch(() => null);
  if (!kept?.ok || !kept.path) return { src: url, envelope: null };
  return { src: kept.path, envelope: await analyzeSong(kept.path) };
};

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
  const began = Date.now();
  const placeholder: MusicSong = { id: `pending-${token}`, genre, steer, state: "making", at: began };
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
        await wait(4_000 * (attempt + 1));
        continue;
      }
      if (!current()) {
        abandon({ jobId });
        return;
      }
      let finished = await followJob(jobId, token);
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
        request = ask();
        if (making) making.key = request.key;
        await wait(2_000);
        continue;
      }
      const { src, envelope } = await keepLocally({ id: jobId }, finished.url);
      if (!current()) return;
      making = null;
      lastMakeMs = Date.now() - began;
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

const advance = (): void => {
  const next = state.next;
  if (!next || next.state !== "ready") return;
  openToken += 1;
  set({ current: next, next: null, playing: true, advanceWhenReady: false, opening: null });
};

const nextLead = (): number => Math.min(NEXT_LEAD_MAX_S, Math.max(NEXT_LEAD_MIN_S, (lastMakeMs / 1000) * 2));

const stationNext = (): void => {
  if (state.next?.state === "ready") {
    advance();
    return;
  }
  openToken += 1;
  set({ current: null, playing: false, advanceWhenReady: true, opening: null });
  if (!state.next) makeNext();
};

const libraryAfterCurrent = (): MusicSong | null => {
  const current = state.current;
  if (!current) return null;
  const index = state.library.findIndex((song) => song.id === current.id);
  return index >= 0 ? (state.library[index + 1] ?? null) : null;
};

let openToken = 0;

const openSong = async (id: string, fresh = false): Promise<void> => {
  const song = state.library.find((entry) => entry.id === id);
  if (!song) return;
  if (state.current?.id === id && !fresh) {
    openToken += 1;
    set({ opening: null, ...(state.playing ? {} : { playing: true }) });
    return;
  }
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
  if (fresh && state.current?.id === id) set({ current: null });
  set({ current: opened, playing: true, advanceWhenReady: false, opening: null, problem: null });
  addToLibrary([opened]);
};

export const music = {
  choose(genre: MusicGenre): void {
    uiState.setItem(GENRE_KEY, genre);
    set({ genre, problem: state.problem?.kind === "sign-in" ? null : state.problem });
  },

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

  followPlayer(playing: boolean): void {
    if (state.current && state.playing !== playing) set({ playing });
  },

  toggle(): void {
    if (state.current) set({ playing: !state.playing });
  },

  canSkip(): boolean {
    return state.station !== null || libraryAfterCurrent() !== null;
  },

  progress(time: number, duration: number, playing: boolean): void {
    if (!playing || !state.playing || !state.current || !state.station || state.next || making || state.problem) return;
    if (!(duration > 0) || duration - time > nextLead() || !signedIn()) return;
    makeNext();
  },

  skip(): void {
    if (state.station) {
      stationNext();
      return;
    }
    const after = libraryAfterCurrent();
    if (after) void openSong(after.id);
  },

  ended(): void {
    if (state.station) {
      stationNext();
      return;
    }
    set({ playing: false });
    if (state.opening) return;
    const after = libraryAfterCurrent();
    if (after) void openSong(after.id);
  },

  play(id: string): void {
    void openSong(id, state.current?.id === id && state.problem?.kind === "failed");
  },

  playbackFailed(): void {
    set({ playing: false, advanceWhenReady: false, problem: { kind: "failed" } });
  },

  retry(): void {
    const failed = state.problem?.kind === "failed";
    set({ problem: null });
    if (failed && !state.station && state.current) {
      void openSong(state.current.id, true);
      return;
    }
    if (state.next?.state === "ready") {
      advance();
      return;
    }
    if (state.station) {
      set({ advanceWhenReady: state.current !== null && !state.playing });
      makeNext();
    }
  },

  clearProblem(): void {
    set({ problem: null });
  },
};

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
