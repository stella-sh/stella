import { createContext, useContext, useEffect, useId, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { driveMediaUrl, type DriveOwner } from "@/features/cloud/CloudFileSource";
import { chatAttachmentDisplayName } from "@stella/contracts/chat-attachments";
import { useTransport, useVolume } from "./MediaControls";
import { useDriveFileRevision } from "@/features/cloud/drive-file-versions";
import { usePlayableAudio } from "./playable-audio";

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
  failed = false;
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
    if (this.pendingSeek !== null && transport.clock.duration > 0) {
      transport.seekRatio(this.pendingSeek);
      this.pendingSeek = null;
    }
    // Start as soon as the native player mounts, even for a stream without a known end.
    if (this.pendingPlay && this.pendingSeek === null) {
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
    this.render(this.active = [...this.active, session]);
  }
  release(key: string, session: Session) {
    if (--session.clients) return;
    // A row can be replaced by another for this same file in one React commit.
    queueMicrotask(() => {
      if (session.clients || this.sessions.get(key) !== session) return;
      this.sessions.delete(key);
      if (this.active.includes(session)) this.render(this.active = this.active.filter((s) => s !== session));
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

function FileSource({ session }: { session: Session }) {
  const drivePath = driveLinkPath(session.path);
  const revision = useDriveFileRevision(session.owner ? null : drivePath);
  const [src, setSrc] = useState(drivePath ? null : session.path);
  useEffect(() => {
    if (!drivePath) return;
    let live = true;
    void driveMediaUrl(drivePath, session.owner).then(
      (url) => {
        if (!live) return;
        session.failed = false;
        setSrc(url);
      },
      () => {
        if (!live) return;
        setSrc(null);
        session.controls = null;
        session.failed = true;
        session.notify();
      },
    );
    return () => { live = false; };
  }, [drivePath, revision, session]);
  const playable = usePlayableAudio(src ?? "");
  return playable ? <FilePlayer key={playable} session={session} src={playable} /> : null;
}

function FilePlayer({ session, src }: { session: Session; src: string }) {
  const id = `file-audio:${useId()}`;
  const transport = useTransport(id, { active: true, hasControls: true, controlsVisibleWhenPlaying: true, needsErrors: true });
  const volume = useVolume(false);
  useLayoutEffect(() => session.update({ id, transport, volume }));
  const title = chatAttachmentDisplayName(driveLinkPath(session.path) ?? session.path).replace(/\.[^.]+$/u, "");
  return <audio id={id} src={src} nowPlaying={{ title }} absolute={{ left: 0, top: 0 }} w={1} h={1} inert muted={volume.muted} volume={volume.volume} />;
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
  return {
    controls,
    clock,
    pendingSeek: session.pendingSeek,
    failed: session.failed || Boolean(clock?.error),
    playing: !session.failed && (session.pendingPlay || Boolean(clock?.playing)),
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
