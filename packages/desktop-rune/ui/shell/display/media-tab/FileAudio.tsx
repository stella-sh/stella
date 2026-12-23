import { createContext, useContext, useEffect, useId, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { BackendRequestError } from "@stella/contracts/backend/client";
import { cloudWorldDriveName, driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { driveFileLink, isConnectionFailure, type DriveOwner } from "@/features/cloud/CloudFileSource";
import { useDriveFileRevision, useDriveFileVersion } from "@/features/cloud/drive-file-versions";
import { lookUpDriveLocalCopy } from "@/features/cloud/DriveLocalCopy";
import { SAYS_WHY } from "@/shared/hooks/use-media-stream-url";
import { translateNow, useT } from "@/shared/i18n";
import { fontSize, look, useTokens } from "../../../theme";
import { AudioControls, useTransport, useVolume } from "./MediaControls";
import { useClip, usePlayableAudio } from "./playable-audio";

type Controls = {
  id: string;
  transport: ReturnType<typeof useTransport>;
  volume: ReturnType<typeof useVolume>;
};

// A file owns a single native player, not one per presentation. Tiles only
// acquire it on interaction; the viewer acquires it to read the duration.
class Session {
  constructor(readonly path: string, readonly owner: DriveOwner) {}
  clients = 0;
  controls: Controls | null = null;
  pendingPlay = false;
  pendingSeek: number | null = null;
  /** Why the file can't be had, in words. */
  failure: string | null = null;
  /** Linked, but not in the Drive yet: another computer is still uploading it. It opens once it's there. */
  arriving = false;
  private listeners = new Set<() => void>();
  private revision = 0;
  snapshot = () => this.revision;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  notify() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }
  update(controls: Controls) {
    this.controls = controls;
    const { transport } = controls;
    if (this.pendingSeek !== null && transport.clock.ready && transport.clock.duration > 0) {
      transport.seekRatio(this.pendingSeek);
      this.pendingSeek = null;
    }
    if (this.pendingPlay && this.pendingSeek === null && transport.clock.ready) {
      this.pendingPlay = false;
      if (!transport.clock.playing) transport.toggle();
    }
    this.notify();
  }
}

class FilePlayers {
  sessions = new Map<string, Session>();
  active: Session[] = [];
  constructor(readonly render: (sessions: Session[]) => void) {}
  acquire(session: Session) {
    if (this.active.includes(session)) return;
    this.active = [...this.active, session];
    this.render(this.active);
  }
  release(key: string, session: Session) {
    if (--session.clients) return;
    // A change of surface may remove the last control and mount its
    // replacement in the same commit. Let that hand-off finish first.
    queueMicrotask(() => {
      if (session.clients || this.sessions.get(key) !== session) return;
      this.sessions.delete(key);
      if (!this.active.includes(session)) return;
      this.active = this.active.filter((s) => s !== session);
      this.render(this.active);
    });
  }
}

const Players = createContext<FilePlayers | null>(null);

export function FileAudioHost({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<Session[]>([]);
  const [players] = useState(() => new FilePlayers(setActive));
  return (
    <Players.Provider value={players}>
      {children}
      {active.map((session) => <FileSource key={fileKey(session.path, session.owner)} session={session} />)}
    </Players.Provider>
  );
}

const fileKey = (path: string, owner: DriveOwner) => JSON.stringify([owner ?? null, path]);

const nameOf = (path: string): string => {
  const drivePath = driveLinkPath(path);
  return drivePath ? cloudWorldDriveName(drivePath) : (path.split(/[\\/]/).pop() ?? path);
};

const whyNot = (error: unknown, session: Session): string => {
  if (isConnectionFailure(error)) return translateNow(session.owner ? "cloudDrive.file.peerOffline" : "cloudDrive.file.offline");
  // The Drive says itself which computer has a file that isn't in it.
  if (error instanceof BackendRequestError && error.reason && SAYS_WHY.has(error.reason)) return error.message;
  return translateNow("cloudDrive.file.loadFailed");
};

// What players say when it's the format: GStreamer without the plugin, AVPlayer, Media Foundation.
const FORMAT_ERROR = /plug-?in|decoder|codec|not.{0,12}support|unsupported|0xc00d(36c4|5212)/i;

function FileSource({ session }: { session: Session }) {
  const drivePath = driveLinkPath(session.path);
  const watched = session.owner ? null : drivePath;
  const revision = useDriveFileRevision(watched);
  const inDrive = typeof useDriveFileVersion(watched) === "string";
  const [arriving, setArriving] = useState(false);
  // Changes only for a file that was waited for, so one that is playing is never looked up again for this.
  const arrived = arriving && inDrive;
  const [src, setSrc] = useState(drivePath ? null : session.path);
  useEffect(() => {
    if (!drivePath) return;
    let live = true;
    const resolve = async () => {
      const copy = session.owner ? null : await lookUpDriveLocalCopy(drivePath);
      return copy?.state === "here" ? copy.path : (await driveFileLink(drivePath, session.owner)).url;
    };
    void resolve().then(
      (url) => {
        if (!live) return;
        session.failure = null;
        session.arriving = false;
        setSrc(url);
        session.notify();
      },
      (error: unknown) => {
        if (!live) return;
        const missing = watched !== null && error instanceof BackendRequestError && error.code === "NOT_FOUND" && !error.reason;
        session.arriving = missing && revision !== "missing";
        session.failure = session.arriving
          ? null
          : missing
            ? translateNow("shell.display.media.movedOrDeleted", { name: nameOf(session.path) })
            : whyNot(error, session);
        session.controls = null;
        setArriving(session.arriving);
        setSrc(null);
        session.notify();
      },
    );
    return () => { live = false; };
  }, [arrived, drivePath, revision, session, watched]);
  const playable = usePlayableAudio(src ?? "");
  return playable ? <FilePlayer key={playable} session={session} src={playable} /> : null;
}

function FilePlayer({ session, src }: { session: Session; src: string }) {
  const id = `file-audio:${useId()}`;
  const transport = useTransport(id, { active: true, hasControls: true, controlsVisibleWhenPlaying: true, needsErrors: true }, undefined, useClip(src));
  const volume = useVolume(false);
  useLayoutEffect(() => session.update({ id, transport, volume }));
  return <audio id={id} src={src} absolute={{ left: 0, top: 0 }} w={1} h={1} inert muted={volume.muted} volume={volume.volume} />;
}

export function useFileAudio(path: string, owner?: DriveOwner, viewer = false) {
  const players = useContext(Players)!;
  const key = fileKey(path, owner);
  let session = players.sessions.get(key);
  if (!session) {
    session = new Session(path, owner);
    players.sessions.set(key, session);
  }
  useLayoutEffect(() => {
    session.clients++;
    if (viewer) players.acquire(session);
    return () => players.release(key, session);
  }, [players, key, session, viewer]);
  useSyncExternalStore(session.subscribe, session.snapshot);
  const controls = session.controls;
  const clock = controls?.transport.clock;
  const failed = session.failure !== null || Boolean(clock?.error);
  return {
    controls,
    clock,
    failed,
    failure:
      session.failure ??
      (clock?.error
        ? FORMAT_ERROR.test(clock.error)
          ? translateNow("shell.display.media.audioFormatUnplayable")
          : driveLinkPath(path)
            ? translateNow("shell.display.media.couldntPlay", { name: nameOf(path) })
            : null
        : null),
    arriving: session.arriving,
    playing: !failed && (session.pendingPlay || Boolean(clock?.playing)),
    pendingSeek: session.pendingSeek,
    toggle() {
      if (controls && session.pendingSeek === null) return controls.transport.toggle();
      players.acquire(session);
      session.pendingPlay = !session.pendingPlay;
      session.notify();
    },
    seekRatio(ratio: number) {
      if (controls && clock?.duration) return controls.transport.seekRatio(ratio);
      players.acquire(session);
      session.pendingSeek = ratio;
      session.notify();
    },
  };
}

const SLOW_MS = 400;

/** `title` over `body`, in the height the audio viewer has. */
export function AudioNotice({ title, body }: { title?: string; body: string }) {
  const tokens = useTokens();
  return (
    <col role="status" w="full" py={12} align="center" gap={4}>
      {title ? <text {...look(fontSize.sm, 500)} color={tokens.c.textStrong} textAlign="center">{title}</text> : null}
      <text {...look(fontSize.xs, 400)} color={tokens.c.textWeak} textAlign="center" balance>{body}</text>
    </col>
  );
}

export function FileAudioControls({ path, owner, onError }: { path: string; owner?: DriveOwner; onError: (message: string | null) => void }) {
  const t = useT();
  const { controls, failed, failure, arriving, toggle, playing } = useFileAudio(path, owner, true);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => { if (failed) onError(failure); }, [failed, failure, onError]);
  if (controls) return <AudioControls {...controls} press={toggle} playing={playing} />;
  if (arriving) return <AudioNotice title={t("shell.display.media.audioArriving")} body={t("shell.display.media.audioArrivingBody")} />;
  return slow && !failed ? <AudioNotice body={t("common.loading")} /> : null;
}
