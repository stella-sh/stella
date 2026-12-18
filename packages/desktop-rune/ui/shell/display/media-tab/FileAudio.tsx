import { createContext, useContext, useEffect, useId, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { driveLinkPath } from "@stella/contracts/cloud-world-paths";
import { driveFileLink, type DriveOwner } from "@/features/cloud/CloudFileSource";
import { useDriveFileRevision } from "@/features/cloud/drive-file-versions";
import { lookUpDriveLocalCopy } from "@/features/cloud/DriveLocalCopy";
import { AudioControls, useTransport, useVolume } from "./MediaControls";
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

function FileSource({ session }: { session: Session }) {
  const drivePath = driveLinkPath(session.path);
  const revision = useDriveFileRevision(session.owner ? null : drivePath);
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
  return {
    controls,
    clock,
    failed: session.failed || Boolean(clock?.error),
    playing: !session.failed && !clock?.error && (session.pendingPlay || Boolean(clock?.playing)),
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

export function FileAudioControls({ path, owner, onError }: { path: string; owner?: DriveOwner; onError: () => void }) {
  const { controls, failed, toggle, playing } = useFileAudio(path, owner, true);
  useEffect(() => { if (failed) onError(); }, [failed, onError]);
  return controls ? <AudioControls {...controls} press={toggle} playing={playing} /> : null;
}
