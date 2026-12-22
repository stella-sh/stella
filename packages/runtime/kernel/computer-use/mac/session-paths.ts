import fs from "node:fs";
import path from "node:path";
import {
  computerSessionsDir,
  computerStateDir,
  readJsonFile,
  resolveComputerSessionId,
} from "../session-fs.js";
import type { SnapshotDocument } from "./ax-format.js";

export type SessionPaths = {
  sessionId: string;
  sessionDir: string;
  statePath: string;
  screenshotPath: string;
};

export const locksDir = () => path.join(computerStateDir(), "locks");
const lockedUseDir = () => path.join(computerStateDir(), "locked-use");

export const deriveScreenshotPath = (statePath: string) => {
  const parsed = path.parse(statePath);
  return path.join(parsed.dir, `${parsed.name}.png`);
};

export const resolveSessionPaths = (
  sessionOverride?: string | null,
): SessionPaths => {
  const sessionId = resolveComputerSessionId(sessionOverride);
  const sessionDir = path.join(computerSessionsDir(), sessionId);
  const statePath = path.join(sessionDir, "last-snapshot.json");
  return {
    sessionId,
    sessionDir,
    statePath,
    screenshotPath: deriveScreenshotPath(statePath),
  };
};

export const ensureStateDirectory = (sessionPaths: SessionPaths) => {
  fs.mkdirSync(computerStateDir(), { recursive: true });
  fs.mkdirSync(locksDir(), { recursive: true });
  fs.mkdirSync(lockedUseDir(), { recursive: true });
  fs.mkdirSync(sessionPaths.sessionDir, { recursive: true });
};

export const readSnapshotDocument = (statePath: string) =>
  readJsonFile<SnapshotDocument>(statePath);

// Native state paths are reused by its AX cache. Never expose the mutable PNG
// beside one as the image for an observation; publish the exact bytes hashed.
const MAX_OBSERVATION_IMAGES = 24;
export const saveObservationImage = (
  session: SessionPaths,
  image: { bytes: Buffer; visualStateId: string },
) => {
  const dir = path.join(session.sessionDir, "observations");
  fs.mkdirSync(dir, { recursive: true });
  const name = `${image.visualStateId}.png`;
  const file = path.join(dir, name);
  if (fs.existsSync(file)) {
    const now = new Date();
    fs.utimesSync(file, now, now);
    return file;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, image.bytes, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  const others = fs
    .readdirSync(dir)
    .filter(
      (entry) => entry !== name && /^visual_[a-f0-9]{20}\.png$/.test(entry),
    );
  if (others.length >= MAX_OBSERVATION_IMAGES) {
    const oldest = others
      .map((entry) => path.join(dir, entry))
      .map((path) => ({ path, time: fs.statSync(path).mtimeMs }))
      .sort((a, b) => a.time - b.time);
    for (const entry of oldest.slice(
      0,
      others.length + 1 - MAX_OBSERVATION_IMAGES,
    )) {
      fs.rmSync(entry.path, { force: true });
    }
  }
  return file;
};
